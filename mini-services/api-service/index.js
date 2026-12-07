// ============================================================================
//  BankResaneh local API service — Bun + bun:sqlite
//  Port: 3002
//
//  IMPORTANT: This service requires Bun (bun:sqlite is Bun-only).
//  When packaged with Electron, a bundled Bun binary is used.
//
//  Tables: users, sessions, shows
//  Default admin: admin / admin (SHA-256 hashed)
//  All endpoints under /api/*
// ============================================================================
import { Database } from 'bun:sqlite';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { validateShowVideos } from './video-validation.mjs';
import { transcodeVideoToMp4, VIDEO_TRANSCODE_LIMITS } from './video-transcode.mjs';
import { importImageFromUrl, optimizeImageBuffer } from './image-import.mjs';

const PORT = parseInt(process.env.PORT || '3002', 10);
// Bind to loopback by default. Public/server deployments must opt in explicitly.
const HOST = process.env.BANKRESANEH_HOST || '127.0.0.1';
const NORMALIZED_HOST = HOST.replace(/^\[|\]$/g, '').toLowerCase();
const IS_LOOPBACK_HOST = NORMALIZED_HOST === 'localhost' || NORMALIZED_HOST === '::1' ||
  /^127(?:\.\d{1,3}){3}$/.test(NORMALIZED_HOST);
const INITIAL_ADMIN_PASSWORD = process.env.BANKRESANEH_ADMIN_PASSWORD || '';

// ---------------------------------------------------------------------------
// DB setup
//   - In dev: writes to ./bankresaneh.sqlite next to index.js
//   - In Electron (bundled): writes to DB_PATH env (user data dir)
//     so user-added shows/edits persist across reinstalls.
// ---------------------------------------------------------------------------
const DB_PATH = process.env.DB_PATH
  ? resolve(process.env.DB_PATH)
  : resolve(import.meta.dir, 'bankresaneh.sqlite');

// Shared report defaults and logo belong to the selected API backend, not to
// the Next.js frontend host. Electron passes its userData directory here.
const APP_DATA_DIR = process.env.BANKRESANEH_DATA_DIR
  ? resolve(process.env.BANKRESANEH_DATA_DIR)
  : resolve(DB_PATH, '..');
const REPORT_SETTINGS_FILE = join(APP_DATA_DIR, 'report-settings.json');
const REPORT_LOGO_FILE = join(APP_DATA_DIR, 'report-logo.bin');
const REPORT_LOGO_META_FILE = join(APP_DATA_DIR, 'report-logo-meta.json');
try { if (!existsSync(APP_DATA_DIR)) mkdirSync(APP_DATA_DIR, { recursive: true }); } catch {}
const DEFAULT_REPORT_SETTINGS = {
  title: 'گزارش جامع آرشیو برنامه‌های تلویزیونی',
  subtitle: 'بانک رسانه — آرشیو تخصصی برنامه‌های تلویزیونی',
  organization: 'بانک رسانه',
  reportText: 'این گزارش به‌صورت خودکار از داده‌های انتخاب‌شده در آرشیو بانک رسانه تهیه شده است. اطلاعات و دسته‌بندی‌ها مطابق داده‌های ثبت‌شده در زمان تهیه گزارش هستند.',
};

// Ensure parent dir exists
try {
  const dir = resolve(DB_PATH, '..');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
} catch (e) { /* ignore */ }

// On first run inside Electron, copy the bundled seed DB
if (process.env.DB_PATH && !existsSync(DB_PATH)) {
  const candidates = [
    resolve(import.meta.dir, 'bankresaneh.sqlite'),
    resolve(process.resourcesPath || '', 'api-service', 'bankresaneh.sqlite'),
  ];
  for (const src of candidates) {
    if (existsSync(src)) {
      try { copyFileSync(src, DB_PATH); console.log('[seed] copied bundled DB'); break; } catch (e) {}
    }
  }
}

// Capture this before Bun opens/creates the SQLite file. It distinguishes a
// genuinely new install from an existing archive whose shows were deleted.
const databaseExistedBeforeOpen = existsSync(DB_PATH);
const db = new Database(DB_PATH, { create: true });
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA recursive_triggers = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'viewer',
    name          TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL DEFAULT 0,
    last_seen     INTEGER NOT NULL DEFAULT 0,
    job_title     TEXT NOT NULL DEFAULT '',
    avatar        TEXT NOT NULL DEFAULT '',
    deputy        TEXT NOT NULL DEFAULT '',
    phone        TEXT NOT NULL DEFAULT '',
    must_change_password INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token    TEXT PRIMARY KEY,
    user_id  INTEGER NOT NULL,
    created  INTEGER NOT NULL,
    expires  INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS login_rate_limits (
    ip_hash       TEXT PRIMARY KEY,
    failure_count INTEGER NOT NULL DEFAULT 0,
    first_attempt INTEGER NOT NULL,
    blocked_until INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_login_rate_limits_expiry
    ON login_rate_limits(blocked_until, first_attempt);
  CREATE TABLE IF NOT EXISTS shows (
    num          INTEGER PRIMARY KEY,
    name         TEXT NOT NULL DEFAULT '',
    category     TEXT NOT NULL DEFAULT '',
    source       TEXT NOT NULL DEFAULT '',
    size         TEXT NOT NULL DEFAULT '',
    viewers      TEXT NOT NULL DEFAULT '',
    style        TEXT NOT NULL DEFAULT '',
    effects      TEXT NOT NULL DEFAULT '',
    layout       TEXT NOT NULL DEFAULT '',
    elements     TEXT NOT NULL DEFAULT '',
    materials    TEXT NOT NULL DEFAULT '',
    colors       TEXT NOT NULL DEFAULT '',
    lighting     TEXT NOT NULL DEFAULT '',
    summary      TEXT NOT NULL DEFAULT '',
    descriptionFa TEXT NOT NULL DEFAULT '',
    operational_capacity TEXT NOT NULL DEFAULT '',
    youtube      TEXT NOT NULL DEFAULT '',
    imdb         TEXT NOT NULL DEFAULT '',
    wikipedia    TEXT NOT NULL DEFAULT '',
    socialPost   TEXT NOT NULL DEFAULT '',
    images       TEXT NOT NULL DEFAULT '[]',
    videos       TEXT NOT NULL DEFAULT '[]',
    program_logo_index INTEGER NOT NULL DEFAULT -1
  );
`);

// --- Add columns that may not exist in older bundled DBs ---
function addColumnIfMissing(table, column, definition) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some(c => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      console.log(`[migration] added ${table}.${column}`);
    }
  } catch (e) {
    console.warn(`[migration] failed to add ${table}.${column}:`, e.message);
  }
}
// Migrate old sessions table columns (created_at → created, expires_at → expires)
// Atomic, fail-safe migration: retain the old table unless copy and validation succeed.
{
  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all();
  const names = new Set(sessionCols.map(c => c.name));
  const hasLegacyColumns = names.has('created_at') || names.has('expires_at');
  const hasCurrentColumns = names.has('created') && names.has('expires');
  if (sessionCols.length && hasLegacyColumns && !hasCurrentColumns) {
    if (!names.has('token') || !names.has('user_id')) throw new Error('[migration] sessions table lacks token/user_id; refusing destructive migration');
    const createdExpr = names.has('created_at') ? 'created_at' : '0';
    const expiresExpr = names.has('expires_at') ? 'expires_at' : '0';
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TABLE IF EXISTS sessions_new');
      db.exec('CREATE TABLE sessions_new (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, FOREIGN KEY (user_id) REFERENCES users(id))');
      db.exec(`INSERT INTO sessions_new (token, user_id, created, expires) SELECT token, user_id, ${createdExpr}, ${expiresExpr} FROM sessions`);
      const oldCount = db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count;
      const newCount = db.prepare('SELECT COUNT(*) AS count FROM sessions_new').get().count;
      if (oldCount !== newCount) throw new Error(`session migration row count mismatch: ${oldCount} -> ${newCount}`);
      db.exec('DROP TABLE sessions');
      db.exec('ALTER TABLE sessions_new RENAME TO sessions');
      db.exec('COMMIT');
      console.log(`[migration] migrated ${newCount} sessions atomically`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
}

addColumnIfMissing('users', 'name', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'last_seen', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'job_title', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'avatar', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'deputy', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'phone', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'created_at', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('users', 'is_super_admin', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'permissions', "TEXT NOT NULL DEFAULT ''");

// User suggestions and messages to the administration.
db.exec(`
  CREATE TABLE IF NOT EXISTS user_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'پیشنهاد',
    status TEXT NOT NULL DEFAULT 'new',
    admin_note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_user_suggestions_created ON user_suggestions(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_user_suggestions_status ON user_suggestions(status, created_at DESC);
`);

// Activity log table — records who did what, when.
db.exec(`
  CREATE TABLE IF NOT EXISTS activity_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL,
    username      TEXT NOT NULL DEFAULT '',
    action        TEXT NOT NULL,
    target_type   TEXT NOT NULL DEFAULT '',
    target_id     TEXT NOT NULL DEFAULT '',
    details       TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL DEFAULT 0
  );
`);
// Shared custom genres — stored server-side so every authorized account/device sees the same list.
db.exec(`
  CREATE TABLE IF NOT EXISTS custom_genres (
    id TEXT PRIMARY KEY,
    name_fa TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#0d7c4a',
    description TEXT NOT NULL DEFAULT '',
    aliases TEXT NOT NULL DEFAULT '[]',
    created_by INTEGER NOT NULL DEFAULT 0,
    updated_by INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
`);
addColumnIfMissing('custom_genres', 'aliases', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('custom_genres', 'is_active', 'INTEGER NOT NULL DEFAULT 1');

// Shared genre attachments — persisted in SQLite so every account/device sees the same file.
db.exec(`
  CREATE TABLE IF NOT EXISTS genre_files (
    genre_id TEXT PRIMARY KEY,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    data BLOB NOT NULL,
    size INTEGER NOT NULL,
    updated_by INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
`);

// Track one-time data migrations so intentionally cleared fields are never
// repopulated from the bundled seed on every application launch.
db.exec(`CREATE TABLE IF NOT EXISTS app_migrations (
  id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
)`);
db.exec('CREATE TABLE IF NOT EXISTS seeded_shows (num INTEGER PRIMARY KEY)');

addColumnIfMissing('shows', 'image_data', 'BLOB');
addColumnIfMissing('shows', 'image_mime', "TEXT NOT NULL DEFAULT 'image/jpeg'");
addColumnIfMissing('shows', 'image_source', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('shows', 'is_film', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('shows', 'tags', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('shows', 'country', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('shows', 'decor_included', 'INTEGER');
addColumnIfMissing('shows', 'operational_capacity', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('shows', 'program_logo_index', 'INTEGER NOT NULL DEFAULT -1');
addColumnIfMissing('shows', 'program_images', "TEXT NOT NULL DEFAULT '[]'");

// Full-text search index for the archive. Triggers keep it in sync with show edits.
let showsFtsAvailable = false;
try {
  const hadShowsFts = !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shows_fts'").get();
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS shows_fts USING fts5(
      name, category, summary, descriptionFa, source, style, effects, layout,
      elements, materials, colors, lighting,
      content='shows', content_rowid='num',
      tokenize='unicode61 remove_diacritics 2',
      prefix='2 3'
    );
    CREATE TRIGGER IF NOT EXISTS shows_fts_ai AFTER INSERT ON shows BEGIN
      INSERT INTO shows_fts(rowid, name, category, summary, descriptionFa, source, style, effects, layout, elements, materials, colors, lighting)
      VALUES (new.num, new.name, new.category, new.summary, new.descriptionFa, new.source, new.style, new.effects, new.layout, new.elements, new.materials, new.colors, new.lighting);
    END;
    CREATE TRIGGER IF NOT EXISTS shows_fts_ad AFTER DELETE ON shows BEGIN
      INSERT INTO shows_fts(shows_fts, rowid, name, category, summary, descriptionFa, source, style, effects, layout, elements, materials, colors, lighting)
      VALUES ('delete', old.num, old.name, old.category, old.summary, old.descriptionFa, old.source, old.style, old.effects, old.layout, old.elements, old.materials, old.colors, old.lighting);
    END;
    CREATE TRIGGER IF NOT EXISTS shows_fts_au AFTER UPDATE ON shows BEGIN
      INSERT INTO shows_fts(shows_fts, rowid, name, category, summary, descriptionFa, source, style, effects, layout, elements, materials, colors, lighting)
      VALUES ('delete', old.num, old.name, old.category, old.summary, old.descriptionFa, old.source, old.style, old.effects, old.layout, old.elements, old.materials, old.colors, old.lighting);
      INSERT INTO shows_fts(rowid, name, category, summary, descriptionFa, source, style, effects, layout, elements, materials, colors, lighting)
      VALUES (new.num, new.name, new.category, new.summary, new.descriptionFa, new.source, new.style, new.effects, new.layout, new.elements, new.materials, new.colors, new.lighting);
    END;
  `);
  if (!hadShowsFts) db.exec("INSERT INTO shows_fts(shows_fts) VALUES ('rebuild')");
  showsFtsAvailable = true;
} catch (error) {
  console.warn('[search] FTS5 unavailable; using SQL fallback:', error.message);
}


// ---------------------------------------------------------------------------
// CORS — allow any localhost/127.0.0.1 port + space-z.ai preview gateway
// ---------------------------------------------------------------------------
function isAllowedOrigin(origin) {
  if (!origin) return false;
  // Check env-based additional origins (production deployments can set
  // CORS_ORIGINS=https://example.com,https://app.example.com).
  const extraOrigins = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (extraOrigins.includes(origin)) return true;
  // Localhost / loopback — always allowed (dev + Electron desktop app,
  // which serves the UI on 127.0.0.1:3000 and the API on 127.0.0.1:3002).
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  // Preview gateway — *.space-z.ai hosts proxy API requests via the
  // XTransformPort query param. The gateway sets the Origin to the
  // session subdomain, so we allow the whole suffix. This is safe
  // because the API listens only on 127.0.0.1 (not exposed to the
  // internet) and the gateway itself enforces session auth.
  if (/^https?:\/\/[^/]*\.space-z\.ai(:\d+)?$/.test(origin)) return true;
  // NOTE: previously we also allowed *.lan and *.local — removed in the
  // CORS hardening pass since those are rarely needed and could be
  // spoofed by a malicious device on the LAN.
  return false;
}
function getCorsHeader(req) {
  const origin = req.headers.get('origin') || '';
  return isAllowedOrigin(origin) ? origin : '';
}

// Validate that a URL points to a Wikipedia/Wikimedia host.
// Used to prevent stored-XSS via the 'wikipedia' column (which the
// frontend renders as a clickable <a href>).
//   ✓ https://en.wikipedia.org/wiki/Foo
//   ✓ https://fa.wikipedia.org/wiki/...
//   ✓ https://commons.wikimedia.org/wiki/...
//   ✗ javascript:alert(1)
//   ✗ https://evil.com/wiki/phishing
function isWikipediaUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  if (!/^https?:\/\//i.test(url)) return false; // reject javascript:, data:, etc.
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    // Allow any language subdomain of wikipedia.org (en, fa, ar, etc.)
    if (/^[a-z]{2,3}\.wikipedia\.org$/.test(host)) return true;
    // Allow commons.wikimedia.org and upload.wikimedia.org
    if (host === 'commons.wikimedia.org' || host === 'upload.wikimedia.org') return true;
    // Allow meta.wikimedia.org
    if (host === 'meta.wikimedia.org') return true;
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function json(body, statusOrReq, maybeReq) {
  let status = 200, req = null;
  if (typeof statusOrReq === 'number') { status = statusOrReq; req = maybeReq; }
  else { req = statusOrReq; }
  const corsOrigin = req ? getCorsHeader(req) : '*';
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
      'Access-Control-Allow-Credentials': 'true',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    },
  });
}
function corsOptions(req) {
  const corsOrigin = req ? getCorsHeader(req) : '*';
  return new Response(null, { status: 204, headers: {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
    'Access-Control-Allow-Credentials': 'true',
  }});
}

function publicUser(u, viewer) {
  if (!u) return null;
  const perms = getUserPermissions(u);
  const base = {
    id: u.id, username: u.username, role: u.role, name: u.name,
    createdAt: u.created_at, lastSeen: u.last_seen,
    online: u.last_seen && (nowSec() - u.last_seen) < 120,
    jobTitle: u.job_title || '', deputy: u.deputy || '', avatar: u.avatar || '',
    mustChangePassword: !!u.must_change_password,
    isActive: !u.is_active ? false : true,
    isSuperAdmin: !!u.is_super_admin,
    permissions: Array.from(perms),
  };
  // Users can always see their own phone. Other users' phone numbers are
  // visible only to admins explicitly granted this permission by super admin.
  if (viewer && (viewer.id === u.id ||
      (viewer.role === 'admin' && hasPermission(viewer, 'view_user_phone')))) {
    base.phone = u.phone || '';
  }
  return base;
}

function normalizePersianPluralSpacing(value) {
  if (typeof value !== 'string') return value;
  // Restore the Persian ZWNJ before the plural suffix "ها" in legacy rows
  // where import/normalization stripped it (e.g. "برنامهها" -> "برنامه‌ها").
  return value.replace(/([\u0600-\u06FF]{2,})\s*ها(?=$|[\s،؛,.!?؟:)\]])/g, '$1\u200cها');
}

function rowToShow(r) {
  if (!r) return null;
  let images = [], videos = [], programImages = [];
  try { images = JSON.parse(r.images || '[]'); } catch {}
  try { programImages = JSON.parse(r.program_images || '[]'); } catch {}
  try { videos = JSON.parse(r.videos || '[]'); } catch {}
  let tags = [];
  try { tags = JSON.parse(r.tags || '[]'); } catch {}
  const fa = normalizePersianPluralSpacing;
  tags = Array.isArray(tags) ? tags.map(fa) : [];
  return {
    num: r.num, name: fa(r.name), category: fa(r.category), source: fa(r.source),
    size: fa(r.size), viewers: fa(r.viewers), style: fa(r.style), effects: fa(r.effects),
    layout: fa(r.layout), elements: fa(r.elements), materials: fa(r.materials),
    colors: fa(r.colors), lighting: fa(r.lighting), summary: fa(r.summary),
    descriptionFa: fa(r.descriptionFa), operationalCapacity: fa(r.operational_capacity || ''), youtube: r.youtube, imdb: r.imdb,
    wikipedia: r.wikipedia, socialPost: fa(r.socialPost), country: fa(r.country || ''),
    images, programImages, videos, tags, programLogo: Number.isInteger(r.program_logo_index) && r.program_logo_index >= 0 ? (images[r.program_logo_index] || '') : '', decorIncluded: r.decor_included == null ? undefined : !!r.decor_included,
    isFilm: !!(r.is_film),
    // Expose the image source so the frontend can:
    //   1. know whether a BLOB image exists (non-empty string)
    //   2. use it as a cache-buster (?v=wikipedia) so cards re-fetch after update
    imageSource: r.image_source || '',
  };
}

const SHOW_COLUMNS = [
  'num', 'name', 'category', 'source', 'size', 'viewers', 'style', 'effects', 'layout',
  'elements', 'materials', 'colors', 'lighting', 'summary', 'descriptionFa', 'operational_capacity',
  'youtube', 'imdb', 'wikipedia', 'socialPost', 'images', 'program_images', 'videos', 'tags',
  'is_film', 'country', 'decor_included', 'program_logo_index',
];
function showToValues(s) {
  return [
    s.num, s.name || '', s.category || '', s.source || '', s.size || '', s.viewers || '',
    s.style || '', s.effects || '', s.layout || '', s.elements || '', s.materials || '',
    s.colors || '', s.lighting || '', s.summary || '', s.descriptionFa || '', s.operationalCapacity || '',
    s.youtube || '', s.imdb || '', s.wikipedia || '', s.socialPost || '',
    JSON.stringify(Array.isArray(s.images) ? s.images : []),
    JSON.stringify(Array.isArray(s.programImages) ? s.programImages : []),
    JSON.stringify(Array.isArray(s.videos) ? s.videos : []),
    JSON.stringify(Array.isArray(s.tags) ? s.tags : []),
    s.isFilm ? 1 : 0, s.country || '',
    s.decorIncluded === undefined ? null : (s.decorIncluded ? 1 : 0),
    Array.isArray(s.images) && typeof s.programLogo === 'string' ? s.images.indexOf(s.programLogo) : -1,
  ];
}


function normalizeCatalogValue(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}
function extractIMDbId(value) {
  const match = String(value || '').match(/tt\d{5,}/i);
  return match ? match[0].toLowerCase() : '';
}
function extractWikipediaTitle(value) {
  try {
    const u = new URL(String(value || ''));
    if (!/(^|\.)wikipedia\.org$/i.test(u.hostname)) return '';
    const match = u.pathname.match(/^\/wiki\/(.+)$/i);
    return match ? normalizeCatalogValue(decodeURIComponent(match[1].replace(/_/g, ' '))) : '';
  } catch { return ''; }
}
function findDuplicateShow(candidate, excludeNum = null) {
  const name = normalizeCatalogValue(candidate?.name);
  const imdb = extractIMDbId(candidate?.imdb);
  const wiki = extractWikipediaTitle(candidate?.wikipedia);
  if (!name && !imdb && !wiki) return null;
  const rows = db.prepare('SELECT num, name, category, imdb, wikipedia FROM shows').all();
  for (const row of rows) {
    if (excludeNum !== null && Number(row.num) === Number(excludeNum)) continue;
    const sameName = name && normalizeCatalogValue(row.name) === name;
    const rowIMDb = extractIMDbId(row.imdb);
    const rowWiki = extractWikipediaTitle(row.wikipedia);
    if (sameName || (imdb && rowIMDb && imdb === rowIMDb) || (wiki && rowWiki && wiki === rowWiki)) {
      return row;
    }
  }
  return null;
}
function getPrimaryGenre(category) {
  const primary = String(category || '').split('|').map(value => value.trim()).filter(Boolean)[0] || 'تعیین نشده';
  // Display legacy category aliases with the current canonical genre name.
  return primary === 'سفر جاده‌ای' ? 'سفرنامه و ماجراجویی' : primary;
}
function rewriteGenreCategory(category, oldName, newName) {
  const oldKey = normalizeCatalogValue(oldName);
  if (!oldKey) return String(category || '');
  const parts = String(category || '').split('|').map(part => part.trim()).filter(Boolean);
  const next = newName === null
    ? parts.filter(part => normalizeCatalogValue(part) !== oldKey)
    : parts.map(part => normalizeCatalogValue(part) === oldKey ? newName : part);
  return next.join(' | ');
}

function getUserById(id) { return db.prepare('SELECT * FROM users WHERE id = ?').get(id); }
function syncShowImageBlob(num, images, programImages) {
  try {
    const inlinePattern = /^data:image\/[a-z0-9.+-]+;base64,/i;
    const dataUrl = (Array.isArray(programImages) ? programImages.find(u => typeof u === 'string' && inlinePattern.test(u)) : null)
      || (Array.isArray(images) ? images.find(u => typeof u === 'string' && inlinePattern.test(u)) : null);
    if (dataUrl) {
      const match = dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
      if (match) {
        const bytes = Buffer.from(match[2], 'base64');
        if (bytes.length > 0 && bytes.length <= 3 * 1024 * 1024) {
          // A fresh timestamp keeps the client cache-buster (?v=…) changing
          // on every save so browsers re-fetch the new card image.
          db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?')
            .run(new Uint8Array(bytes), match[1].toLowerCase(), 'upload-' + nowSec(), num);
          return;
        }
      }
    }
    // No inline image left in either gallery → clear a stale BLOB so cards
    // don't keep showing a removed image. External URLs don't need the BLOB.
    const bothEmpty = (!Array.isArray(images) || images.length === 0)
      && (!Array.isArray(programImages) || programImages.length === 0);
    if (bothEmpty) {
      db.prepare("UPDATE shows SET image_data = NULL, image_source = '' WHERE num = ?").run(num);
    }
  } catch (e) {
    console.warn('[image-sync] failed for show ' + num + ':', e.message);
  }
}
function getUserByUsername(username) { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function getSocialEncryptionKey() {
  const configured = String(process.env.BANKRESANEH_SOCIAL_ENCRYPTION_KEY || '').trim();
  if (configured) {
    try {
      const key = /^[a-f0-9]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
      return key.length === 32 ? key : null;
    } catch { return null; }
  }
  // Hosted services must use a stable secret environment variable. A local
  // desktop API may create a persistent per-install key beside its user DB.
  if (!IS_LOOPBACK_HOST) return null;
  const keyPath = join(APP_DATA_DIR, 'social-bot.key');
  try {
    if (existsSync(keyPath)) {
      const saved = readFileSync(keyPath);
      return saved.length === 32 ? saved : null;
    }
    const generated = randomBytes(32);
    try {
      writeFileSync(keyPath, generated, { flag: 'wx', mode: 0o600 });
      return generated;
    } catch {
      if (existsSync(keyPath)) {
        const saved = readFileSync(keyPath);
        return saved.length === 32 ? saved : null;
      }
      return null;
    }
  } catch { return null; }
}

function backfillSocialTokenFingerprints() {
  const legacyRows = db.prepare("SELECT user_id, platform, token_ciphertext, token_iv, token_auth_tag FROM social_bot_credentials WHERE token_fingerprint = ''").all();
  if (!legacyRows.length) return;
  const key = getSocialEncryptionKey();
  if (!key) {
    console.warn('[social] legacy credential fingerprints need the stable encryption key before new bot configs can be saved');
    return;
  }
  const update = db.prepare('UPDATE social_bot_credentials SET token_fingerprint = ? WHERE user_id = ? AND platform = ?');
  for (const row of legacyRows) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(row.token_iv, 'base64'));
      decipher.setAuthTag(Buffer.from(row.token_auth_tag, 'base64'));
      const token = Buffer.concat([
        decipher.update(Buffer.from(row.token_ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      const fingerprint = createHash('sha256').update(token, 'utf8').digest('hex');
      update.run(fingerprint, row.user_id, row.platform);
    } catch {
      console.warn('[social] unable to backfill a legacy bot-token fingerprint; credential changes remain blocked until the original key is restored');
    }
  }
}
backfillSocialTokenFingerprints();

function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// Manager is the senior operational role; admin has broad access but cannot administer manager accounts.
const ALL_PERMISSIONS = {
  manage_users: ['admin', 'manager'], create_admins: ['admin', 'manager'], suspend_users: ['admin', 'manager'],
  add_shows: ['admin', 'manager'], edit_shows: ['admin', 'manager'], delete_shows: ['admin', 'manager'],
  manage_genres: ['admin', 'manager'], manage_settings: ['admin', 'manager'], view_activity: ['admin', 'manager'],
  view_user_phone: ['admin', 'manager'], export_reports: ['admin', 'manager'],
};
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user) || user.role === 'manager') return new Set(Object.keys(ALL_PERMISSIONS));
  if (user.role === 'editor') {
    const stored = String(user.permissions || '').trim();
    if (stored === 'NONE') return new Set();
    if (stored) return new Set(stored.split(',').filter(permission => ALL_PERMISSIONS[permission]));
    return new Set(['add_shows', 'edit_shows', 'export_reports']);
  }
  if (user.role === 'admin') {
    const stored = String(user.permissions || '').trim();
    if (stored === 'NONE') return new Set();
    if (stored) return new Set(stored.split(',').filter(permission => ALL_PERMISSIONS[permission]));
    return new Set(Object.keys(ALL_PERMISSIONS).filter(permission => permission !== 'view_user_phone'));
  }
  const stored = String(user.permissions || '').trim();
  if (!stored || stored === 'NONE') return new Set();
  return new Set(stored.split(',').filter(permission => permission === 'export_reports'));
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  // Session authorization is determined by the user's role and permissions.
  if (!user || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no ' { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      syncShowImageBlob(body.num, body.images, body.programImages);
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      syncShowImageBlob(num, merged.images, merged.programImages);
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
 — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${salt}${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
);
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split(' { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
);
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes(' { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
)) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split(' { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
);
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 0)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin using the configured initial credential');
  } else if (stillUsingPublicDefault && !IS_LOOPBACK_HOST) {
    // Replace the public credential on remote hosts without rewriting unrelated legacy flags.
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
    console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Social bot credentials: per-user encrypted storage -----
    if (pathname === '/api/social-bot/config' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const own = db.prepare('SELECT platform, chat_id, is_primary, updated_at FROM social_bot_credentials WHERE user_id = ? ORDER BY platform').all(user.id);
      const isDesignatedAdmin = user.role === 'admin' && !!db.prepare('SELECT 1 FROM social_official_publishers WHERE user_id = ?').get(user.id);
      const canPublishOfficial = user.role === 'manager' || isDesignatedAdmin;
      const result = { personal: own.map(row => ({ platform: row.platform, chatId: row.chat_id, isPrimary: !!row.is_primary, updatedAt: row.updated_at })), canDesignatePrimary: user.role === 'manager', canPublishOfficial };
      if (user.role === 'manager') {
        result.officialPublishers = db.prepare(`SELECT u.id, u.username, u.name FROM social_official_publishers p JOIN users u ON u.id = p.user_id WHERE u.role = 'admin' ORDER BY u.id`).all();
        result.eligibleAdmins = db.prepare(`SELECT id, username, name FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id`).all();
      }
      if (canPublishOfficial) {
        const primary = db.prepare('SELECT platform, chat_id, user_id FROM social_bot_credentials WHERE is_primary = 1 ORDER BY platform').all();
        result.primary = primary.map(row => ({ platform: row.platform, chatId: row.chat_id, ownerUserId: row.user_id }));
      }
      return json(result, req);
    }

    if (pathname === '/api/social-bot/config' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key => !['platform', 'token', 'chatId', 'isPrimary'].includes(key))) {
        return json({ error: 'فقط پلتفرم، توکن ربات، شناسه کانال و وضعیت توکن اصلی پذیرفته می‌شود' }, 400, req);
      }
      const platform = String(body?.platform || '');
      const token = String(body?.token || '').trim();
      const chatId = String(body?.chatId || '').trim();
      const requestPrimary = body?.isPrimary === true;
      if (!['telegram', 'bale'].includes(platform) || !/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(token) || !chatId || chatId.length > 200) {
        return json({ error: 'پلتفرم، توکن یا شناسه مقصد معتبر نیست' }, 400, req);
      }
      if (requestPrimary && user.role !== 'manager') return json({ error: 'فقط مدیر می‌تواند ربات اصلی سازمان را تعیین کند' }, 403, req);
      const key = getSocialEncryptionKey();
      if (!key) return json({ error: 'کلید رمزگذاری پایدار توکن‌های انتشار روی سرور تنظیم نشده است' }, 503, req);
      const legacyFingerprintCount = db.prepare("SELECT COUNT(*) AS count FROM social_bot_credentials WHERE token_fingerprint = ''").get().count;
      if (legacyFingerprintCount > 0) return json({ error: 'تنظیمات ربات قدیمی هنوز با کلید قبلی تطبیق داده نشده‌اند؛ ابتدا کلید رمزگذاری اصلی را روی سرور بازیابی کنید' }, 503, req);
      const tokenFingerprint = createHash('sha256').update(token, 'utf8').digest('hex');
      const duplicateToken = db.prepare('SELECT user_id, platform, is_primary FROM social_bot_credentials WHERE token_fingerprint = ? AND NOT (user_id = ? AND platform = ?) LIMIT 1')
        .get(tokenFingerprint, user.id, platform);
      if (duplicateToken) return json({ error: 'این توکن قبلاً به حساب دیگری اختصاص یافته و قابل استفاده به‌عنوان ربات شخصی نیست' }, 403, req);
      const apiBase = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
      let verifiedChatId = chatId;
      try {
        const meRes = await fetch(`${apiBase}/bot${token}/getMe`, { signal: AbortSignal.timeout(15000) });
        const me = await meRes.json();
        if (!me?.ok) return json({ error: 'توکن ربات معتبر نیست' }, 400, req);
        const chatRes = await fetch(`${apiBase}/bot${token}/getChat?chat_id=${encodeURIComponent(chatId)}`, { signal: AbortSignal.timeout(15000) });
        const chat = await chatRes.json();
        if (!chat?.ok || chat.result?.type !== 'channel') return json({ error: 'مقصد باید کانال باشد و ربات به آن دسترسی داشته باشد' }, 400, req);
        verifiedChatId = String(chat.result.id || chatId);
        const memberRes = await fetch(`${apiBase}/bot${token}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(me.result.id)}`, { signal: AbortSignal.timeout(15000) });
        const member = await memberRes.json();
        if (!member?.ok || !['administrator', 'creator'].includes(member.result?.status) || member.result?.can_post_messages === false) {
          return json({ error: 'ربات باید در کانال مقصد مدیر و دارای مجوز انتشار باشد' }, 400, req);
        }
      } catch {
        return json({ error: 'بررسی دسترسی ربات به مقصد ناموفق بود' }, 502, req);
      }
      if (requestPrimary) {
        const personalCollision = db.prepare('SELECT user_id FROM social_bot_credentials WHERE platform = ? AND is_primary = 0 AND chat_id = ? AND user_id != ? LIMIT 1').get(platform, verifiedChatId, user.id);
        if (personalCollision) return json({ error: 'این کانال به‌عنوان مقصد شخصی یک کاربر ثبت شده است؛ ابتدا آن تنظیم شخصی باید حذف شود' }, 409, req);
      } else {
        const official = db.prepare('SELECT chat_id FROM social_bot_credentials WHERE platform = ? AND is_primary = 1').get(platform);
        if (official && String(official.chat_id) === verifiedChatId) {
          return json({ error: 'کانال رسمی سازمان را نمی‌توان به‌عنوان مقصد ربات شخصی ثبت کرد' }, 403, req);
        }
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      const authTag = cipher.getAuthTag();
      db.transaction(() => {
        if (requestPrimary) db.prepare('UPDATE social_bot_credentials SET is_primary = 0 WHERE platform = ? AND is_primary = 1').run(platform);
        db.prepare(`INSERT INTO social_bot_credentials (user_id, platform, chat_id, token_ciphertext, token_iv, token_auth_tag, token_fingerprint, is_primary, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(user_id, platform) DO UPDATE SET chat_id=excluded.chat_id, token_ciphertext=excluded.token_ciphertext, token_iv=excluded.token_iv, token_auth_tag=excluded.token_auth_tag, token_fingerprint=excluded.token_fingerprint, is_primary=excluded.is_primary, updated_at=excluded.updated_at`)
          .run(user.id, platform, verifiedChatId, ciphertext.toString('base64'), iv.toString('base64'), authTag.toString('base64'), tokenFingerprint, requestPrimary ? 1 : 0, nowSec());
      })();
      logActivity(user, requestPrimary ? 'set_official_social_bot' : 'save_personal_social_bot', 'social_bot', platform, `platform=${platform}; destination=${verifiedChatId}`);
      return json({ success: true, platform, chatId: verifiedChatId, isPrimary: requestPrimary, tokenStoredEncrypted: true }, req);
    }

    if (pathname === '/api/social-bot/config' && method === 'DELETE') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const platform = String(url.searchParams.get('platform') || '');
      if (!['telegram', 'bale'].includes(platform)) return json({ error: 'پلتفرم نامعتبر است' }, 400, req);
      const existing = db.prepare('SELECT is_primary FROM social_bot_credentials WHERE user_id = ? AND platform = ?').get(user.id, platform);
      if (existing?.is_primary && user.role !== 'manager') return json({ error: 'فقط مدیر می‌تواند ربات اصلی سازمان را حذف کند' }, 403, req);
      db.prepare('DELETE FROM social_bot_credentials WHERE user_id = ? AND platform = ?').run(user.id, platform);
      logActivity(user, 'delete_social_bot', 'social_bot', platform, 'Removed own bot configuration');
      return json({ success: true }, req);
    }

    if (pathname === '/api/social-bot/official-publishers' && method === 'PUT') {
      const actor = requireRole(req, ['manager']);
      if (!actor) return permissionFailure(req, 'فقط مدیر می‌تواند ادمین‌های مجاز انتشار در کانال اصلی را تعیین کند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const ids = Array.isArray(body?.userIds) ? [...new Set(body.userIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))] : null;
      if (!ids || ids.length > 100) return json({ error: 'فهرست ادمین‌های مجاز معتبر نیست' }, 400, req);
      const admins = ids.length ? db.prepare(`SELECT id FROM users WHERE role = 'admin' AND is_active = 1 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
      if (admins.length !== ids.length) return json({ error: 'فقط حساب‌های ادمین فعال قابل انتخاب هستند' }, 400, req);
      db.transaction(() => {
        db.prepare('DELETE FROM social_official_publishers').run();
        const insert = db.prepare('INSERT INTO social_official_publishers (user_id, designated_by, created_at) VALUES (?, ?, ?)');
        for (const id of ids) insert.run(id, actor.id, nowSec());
      })();
      logActivity(actor, 'designate_official_publishers', 'social_bot', 'official', `adminIds=${ids.join(',')}`);
      return json({ success: true, userIds: ids }, req);
    }

    // ----- Secure social publishing: server-selected credentials + archive-only content -----
    if (pathname === '/api/social-bot/publish' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key => !['platform', 'destination', 'showNums'].includes(key))) {
        return json({ error: 'فقط پلتفرم، نوع مقصد و شناسه برنامه‌های آرشیو پذیرفته می‌شود' }, 400, req);
      }
      const platform = String(body?.platform || '');
      const destination = String(body?.destination || '');
      if (!['telegram', 'bale'].includes(platform) || !['official', 'personal'].includes(destination)) {
        return json({ error: 'پلتفرم یا مقصد انتشار نامعتبر است' }, 400, req);
      }
      const showNums = Array.isArray(body?.showNums)
        ? [...new Set(body.showNums.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 10)
        : [];
      if (!showNums.length || showNums.length !== body.showNums.length) {
        return json({ error: 'حداقل یک برنامه معتبر از آرشیو انتخاب کنید' }, 400, req);
      }

      let credential;
      if (destination === 'official') {
        const isManager = user.role === 'manager';
        const isDesignatedAdmin = user.role === 'admin' && !!db.prepare(
          'SELECT 1 FROM social_official_publishers WHERE user_id = ?'
        ).get(user.id);
        if (!isManager && !isDesignatedAdmin) {
          return json({ error: 'اجازه انتشار در کانال رسمی سازمان برای این حساب ثبت نشده است' }, 403, req);
        }
        credential = db.prepare(
          'SELECT * FROM social_bot_credentials WHERE platform = ? AND is_primary = 1'
        ).get(platform);
      } else {
        credential = db.prepare(
          'SELECT * FROM social_bot_credentials WHERE user_id = ? AND platform = ? AND is_primary = 0'
        ).get(user.id, platform);
        if (credential) {
          const official = db.prepare('SELECT chat_id FROM social_bot_credentials WHERE platform = ? AND is_primary = 1').get(platform);
          if (official && String(official.chat_id) === String(credential.chat_id)) {
            return json({ error: 'کانال رسمی سازمان فقط از مسیر انتشار رسمی قابل استفاده است' }, 403, req);
          }
        }
      }
      if (!credential) return json({ error: destination === 'official'
        ? 'توکن اصلی سازمان برای این پلتفرم تنظیم نشده است'
        : 'ابتدا ربات شخصی خود را تنظیم کنید' }, 404, req);

      const key = getSocialEncryptionKey();
      if (!key) return json({ error: 'کلید رمزگذاری پایدار توکن‌های انتشار روی سرور تنظیم نشده است' }, 503, req);

      let token = '';
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(credential.token_iv, 'base64'));
        decipher.setAuthTag(Buffer.from(credential.token_auth_tag, 'base64'));
        token = Buffer.concat([
          decipher.update(Buffer.from(credential.token_ciphertext, 'base64')),
          decipher.final(),
        ]).toString('utf8');
      } catch {
        return json({ error: 'بازیابی امن توکن ربات ناموفق بود؛ تنظیمات ربات را دوباره ذخیره کنید' }, 500, req);
      }

      const rows = db.prepare(
        'SELECT num, name, category, summary, descriptionFa, socialPost, videos, program_images, images, decor_included, image_data, image_mime, image_source FROM shows WHERE num IN (' +
        showNums.map(() => '?').join(',') + ') ORDER BY num'
      ).all(...showNums);
      if (rows.length !== showNums.length) return json({ error: 'یکی از برنامه‌های انتخاب‌شده دیگر در آرشیو وجود ندارد' }, 404, req);

      // Caption is composed only from persisted archive fields. The browser
      // cannot replace titles, descriptions, media, or the publication text.
      const caption = rows.map(show => {
        const title = String(show.name || '').trim();
        const category = String(show.category || '').split('|').map(v => v.trim()).filter(Boolean)[0] || '';
        const prepared = String(show.socialPost || show.summary || show.descriptionFa || '').trim();
        return [title ? '🎬 ' + title : '', category ? 'دسته‌بندی: ' + category : '', prepared].filter(Boolean).join('\n');
      }).filter(Boolean).join('\n\n').trim();
      if (!caption) return json({ error: 'برای برنامه‌های انتخاب‌شده متن آماده انتشار در آرشیو وجود ندارد' }, 400, req);

      const hasMedia = rows.length === 1 && (!!rows[0].image_data || String(rows[0].program_images || '[]') !== '[]' || String(rows[0].videos || '[]') !== '[]');
      const maxCaption = hasMedia ? 1024 : 4096;
      if (caption.length > maxCaption) return json({ error: 'متن آماده ' + caption.length + ' نویسه است و از سقف ' + maxCaption + ' بیشتر است' }, 400, req);

      let auditId = null;
      try {
        const audit = db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(user.id, user.username, 'publish_social_post_attempt', destination, showNums.join(','), 'platform=' + platform + '; destination=' + credential.chat_id + '; status=attempt', nowSec());
        auditId = Number(audit.lastInsertRowid);
      } catch {
        return json({ error: 'ثبت رویداد انتشار در گزارش امنیتی ناموفق بود؛ ارسال انجام نشد' }, 500, req);
      }

      const apiBase = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
      const markAuditFailure = message => {
        try {
          db.prepare('UPDATE activity_log SET action = ?, details = ? WHERE id = ?')
            .run('publish_social_post_failed', 'platform=' + platform + '; destination=' + credential.chat_id + '; error=' + String(message).slice(0, 300), auditId);
        } catch {}
      };
      try {
        const meRes = await fetch(apiBase + '/bot' + token + '/getMe', { signal: AbortSignal.timeout(15000) });
        const me = await meRes.json();
        if (!me?.ok) {
          markAuditFailure('bot token invalid');
          return json({ error: 'توکن ربات دیگر معتبر نیست' }, 400, req);
        }
        const chatRes = await fetch(apiBase + '/bot' + token + '/getChat?chat_id=' + encodeURIComponent(credential.chat_id), { signal: AbortSignal.timeout(15000) });
        const chat = await chatRes.json();
        if (!chat?.ok || chat.result?.type !== 'channel') {
          markAuditFailure('destination is not an accessible channel');
          return json({ error: 'دسترسی ربات به کانال مقصد تأیید نشد' }, 403, req);
        }
        const memberRes = await fetch(apiBase + '/bot' + token + '/getChatMember?chat_id=' + encodeURIComponent(credential.chat_id) + '&user_id=' + encodeURIComponent(me.result.id), { signal: AbortSignal.timeout(15000) });
        const member = await memberRes.json();
        if (!member?.ok || !['administrator', 'creator'].includes(member.result?.status) || member.result?.can_post_messages === false) {
          markAuditFailure('bot lacks channel posting permission');
          return json({ error: 'ربات در کانال مقصد مجوز انتشار ندارد' }, 403, req);
        }

        let imageBytes = null;
        let imageMime = 'image/jpeg';
        let imageUrl = '';
        let videoBytes = null;
        let videoUrl = '';
        if (rows.length === 1) {
          const show = rows[0];
          let programImages = [];
          let legacyImages = [];
          try { programImages = JSON.parse(show.program_images || '[]'); } catch {}
          try { legacyImages = JSON.parse(show.images || '[]'); } catch {}
          const isImageSource = value => typeof value === 'string' && (/^data:image\/(?:jpeg|png);base64,/i.test(value) || (() => {
            try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; }
          })());
          const selectedImage = (Array.isArray(programImages) ? programImages.find(isImageSource) : null)
            || (show.decor_included !== 1 && Array.isArray(legacyImages) ? legacyImages.find(isImageSource) : null);
          if (selectedImage && selectedImage.startsWith('data:')) {
            const match = selectedImage.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=\r\n]+)$/i);
            if (match) {
              const bytes = Buffer.from(match[2], 'base64');
              if (bytes.length > 0 && bytes.length <= 5 * 1024 * 1024) {
                imageBytes = bytes;
                imageMime = match[1].toLowerCase();
              }
            }
          } else if (selectedImage) imageUrl = selectedImage;
          else if (show.image_data) {
            imageBytes = Buffer.from(show.image_data);
            imageMime = String(show.image_mime || 'image/jpeg');
            if (imageBytes.length > 5 * 1024 * 1024) imageBytes = null;
            else if (!/^image\/(?:jpeg|png)$/.test(imageMime)) {
              try {
                const sharp = (await import('sharp')).default;
                imageBytes = await sharp(imageBytes).rotate().jpeg({ quality: 86, mozjpeg: true }).toBuffer();
                imageMime = 'image/jpeg';
              } catch { imageBytes = null; }
            }
          }

          let videos = [];
          try { videos = JSON.parse(show.videos || '[]'); } catch {}
          const candidate = Array.isArray(videos) ? videos.find(v => typeof v === 'string' && (
            /^data:video\/mp4;base64,/i.test(v) || (() => { try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && /\.mp4$/i.test(u.pathname); } catch { return false; } })()
          )) : '';
          if (candidate) {
            if (candidate.startsWith('data:video/mp4;base64,')) {
              const match = candidate.match(/^data:video\/mp4;base64,([A-Za-z0-9+/=\r\n]+)$/i);
              if (match) {
                const bytes = Buffer.from(match[1], 'base64');
                if (bytes.length >= 12 && bytes.length <= 48 * 1024 * 1024 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') videoBytes = bytes;
              }
            } else videoUrl = candidate;
          }
        }

        let response;
        let methodName;
        const hasVideo = !!(videoBytes || videoUrl);
        const hasImage = !!(imageBytes || imageUrl);
        if (hasVideo && hasImage) {
          const media = [
            { type: 'video', media: videoBytes ? 'attach://program_video' : videoUrl, caption },
            { type: 'photo', media: imageBytes ? 'attach://program_image' : imageUrl },
          ];
          if (videoBytes || imageBytes) {
            const form = new FormData();
            form.set('chat_id', credential.chat_id);
            form.set('media', JSON.stringify(media));
            if (videoBytes) form.set('program_video', new Blob([videoBytes], { type: 'video/mp4' }), 'program.mp4');
            if (imageBytes) form.set('program_image', new Blob([imageBytes], { type: imageMime }), 'program.jpg');
            response = await fetch(apiBase + '/bot' + token + '/sendMediaGroup', { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
          } else {
            response = await fetch(apiBase + '/bot' + token + '/sendMediaGroup', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: credential.chat_id, media }),
              signal: AbortSignal.timeout(120000),
            });
          }
          methodName = 'sendMediaGroup';
        } else if (videoBytes || videoUrl) {
          if (videoBytes) {
            const form = new FormData();
            form.set('chat_id', credential.chat_id);
            form.set('video', new Blob([videoBytes], { type: 'video/mp4' }), 'program.mp4');
            form.set('caption', caption);
            response = await fetch(apiBase + '/bot' + token + '/sendVideo', { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
          } else {
            response = await fetch(apiBase + '/bot' + token + '/sendVideo', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: credential.chat_id, video: videoUrl, caption }),
              signal: AbortSignal.timeout(120000),
            });
          }
          methodName = 'sendVideo';
        } else if (imageBytes || imageUrl) {
          if (imageBytes) {
            const form = new FormData();
            form.set('chat_id', credential.chat_id);
            form.set('photo', new Blob([imageBytes], { type: imageMime }), 'program.jpg');
            form.set('caption', caption);
            response = await fetch(apiBase + '/bot' + token + '/sendPhoto', { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
          } else {
            response = await fetch(apiBase + '/bot' + token + '/sendPhoto', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: credential.chat_id, photo: imageUrl, caption }),
              signal: AbortSignal.timeout(60000),
            });
          }
          methodName = 'sendPhoto';
        } else {
          response = await fetch(apiBase + '/bot' + token + '/sendMessage', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: credential.chat_id, text: caption }),
            signal: AbortSignal.timeout(20000),
          });
          methodName = 'sendMessage';
        }
        const result = await response.json().catch(() => ({}));
        if (!result?.ok) {
          const failure = String(result?.description || 'ارسال به کانال ناموفق بود').slice(0, 300);
          try {
            db.prepare('UPDATE activity_log SET action = ?, details = ? WHERE id = ?')
              .run('publish_social_post_failed', 'platform=' + platform + '; destination=' + credential.chat_id + '; error=' + failure, auditId);
          } catch {}
          return json({ error: failure }, 502, req);
        }
        const messageIds = Array.isArray(result.result)
          ? result.result.map(item => item.message_id).filter(Number.isSafeInteger)
          : [result.result?.message_id].filter(Number.isSafeInteger);
        try {
          db.prepare('UPDATE activity_log SET action = ?, details = ? WHERE id = ?')
            .run('publish_social_post', 'platform=' + platform + '; destination=' + credential.chat_id + '; shows=' + showNums.join(',') + '; messageIds=' + messageIds.join(','), auditId);
        } catch { /* the pre-send audit entry still records the action */ }
        return json({ ok: true, method: methodName, messageIds, destination, platform }, req);
      } catch (error) {
        try {
          db.prepare('UPDATE activity_log SET action = ?, details = ? WHERE id = ?')
            .run('publish_social_post_failed', 'platform=' + platform + '; destination=' + credential.chat_id + '; error=' + (error?.name || 'network'), auditId);
        } catch {}
        console.warn('[social-publish] failed:', error?.name || 'Error');
        return json({ error: 'ارتباط با سرویس انتشار یا بررسی مجوز کانال ناموفق بود' }, 502, req);
      }
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin', 'manager']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin', 'manager']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Suggestions feature settings -----
    // Manager (super_admin or manage_settings) can enable/disable the user
    // suggestion box and control whether admins can view the inbox.
    if (pathname === '/api/settings/suggestions' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const settings = readSuggestionsSettings();
      const isManager = !!user.is_super_admin || hasPermission(user, 'manage_settings');
      // Regular users only need to know whether they can submit.
      if (!isManager) return json({ enabled: settings.enabled }, req);
      return json(settings, req);
    }
    if (pathname === '/api/settings/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (!user.is_super_admin && !hasPermission(user, 'manage_settings')) {
        return permissionFailure(req, 'فقط مدیر سیستم می‌تواند تنظیمات پیشنهادات را تغییر دهد');
      }
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      const current = readSuggestionsSettings();
      const next = {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
        adminViewAllowed: typeof body.adminViewAllowed === 'boolean' ? body.adminViewAllowed : current.adminViewAllowed,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = SUGGESTIONS_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, SUGGESTIONS_SETTINGS_FILE);
        logActivity(user, 'update_settings', 'settings', 'suggestions', 'enabled=' + next.enabled + ' adminView=' + next.adminViewAllowed);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات پیشنهادات ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'manager', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin', 'manager']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin', 'manager']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin', 'manager']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'manager', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'manager', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'manager', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 52 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 50 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۵۰ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2 { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
 and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'manager', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'manager', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && !['admin', 'manager'].includes(user.role) && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // Persist the first inline image as the DB BLOB so /api/image/<num>
      // (cards, PDF export) can serve it.
      syncShowImageBlob(body.num, body.images, body.programImages);
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && !['admin', 'manager'].includes(user.role) && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      // Keep the DB card-image BLOB in sync with the gallery's inline images.
      syncShowImageBlob(num, merged.images, merged.programImages);
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'manager', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      if (role === 'manager' && admin.role !== 'admin' && !isSuperAdmin(admin)) {
        return json({ error: 'فقط ادمین مجاز به ایجاد حساب مدیر است' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);
      if (id === admin.id && (body.role || body.isActive !== undefined || body.newPassword)) return json({ error: 'تغییر نقش، تعلیق یا بازنشانی رمز حساب خودتان از این بخش مجاز نیست' }, 403, req);
      if (admin.role === 'admin' && target.role === 'manager' && !isSuperAdmin(admin) && (body.role !== undefined || body.isActive !== undefined || body.permissions !== undefined || body.newPassword !== undefined)) return json({ error: 'ادمین اجازه تغییر سطح دسترسی یا وضعیت حساب مدیر را ندارد' }, 403, req);
      if (admin.role === 'manager' && target.role === 'manager' && target.id !== admin.id && !isSuperAdmin(admin)) return json({ error: 'مدیر نمی‌تواند حساب مدیر هم‌سطح را تغییر دهد' }, 403, req);
      if (body.newPassword !== undefined) {
        const nextPassword = String(body.newPassword || '');
        if (nextPassword.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
        if (isSuperAdmin(target) && !isSuperAdmin(admin)) return json({ error: 'بازنشانی رمز مدیر اصلی مجاز نیست' }, 403, req);
        const passwordHash = await hashPassword(nextPassword);
        db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(passwordHash, id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
        logActivity(admin, 'reset_user_password', 'user', id, `Reset password for "${target.username}"`);
        return json({ success: true, message: 'رمز عبور بازنشانی شد؛ کاربر باید با رمز جدید وارد شود' }, req);
      }

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // Managers may restrict admin accounts; admins and managers may grant viewers PDF export.
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        const canEditTargetPermissions =
          target.role === 'admin'
            ? (admin.role === 'manager' || isSuperAdmin(admin))
            : ['viewer', 'editor'].includes(target.role)
              ? (admin.role === 'admin' || admin.role === 'manager' || isSuperAdmin(admin))
              : false;
        if (!canEditTargetPermissions) return json({ error: 'اجازه تغییر اختیارات این نقش را ندارید' }, 403, req);
        const allowedPermissions = target.role === 'viewer' ? ['export_reports'] : Object.keys(ALL_PERMISSIONS);
        newPerms = body.permissions.filter(permission => allowedPermissions.includes(permission)).join(',');
        if (['admin', 'editor'].includes(target.role) && newPerms === '') newPerms = 'NONE';
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms || 'NONE'}`);
      }

      if (body.role && !['admin', 'manager', 'editor', 'viewer'].includes(body.role)) return json({ error: 'نقش انتخاب‌شده معتبر نیست' }, 400, req);
      if (body.role && body.role !== target.role && target.role === 'admin' && admin.role !== 'manager' && !isSuperAdmin(admin)) return json({ error: 'فقط مدیر می‌تواند نقش ادمین را تغییر دهد' }, 403, req);

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // Revoke organization publishing authority immediately when a designated
      // admin loses the admin role or is suspended. A demoted manager's primary
      // token and publisher designations must not survive the role change.
      if (target.role === 'admin' && newRole !== 'admin') {
        db.prepare('DELETE FROM social_official_publishers WHERE user_id = ?').run(id);
      }
      if (target.role === 'manager' && newRole !== 'manager') {
        db.prepare('DELETE FROM social_bot_credentials WHERE user_id = ? AND is_primary = 1').run(id);
        db.prepare('DELETE FROM social_official_publishers WHERE designated_by = ?').run(id);
      }
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM social_official_publishers WHERE user_id = ?').run(id);
        if (target.role === 'manager') {
          db.prepare('DELETE FROM social_bot_credentials WHERE user_id = ? AND is_primary = 1').run(id);
          db.prepare('DELETE FROM social_official_publishers WHERE designated_by = ?').run(id);
        }
      }
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      if (admin.role === 'admin' && target.role === 'manager' && !isSuperAdmin(admin)) return json({ error: 'ادمین اجازه حذف حساب مدیر را ندارد' }, 403, req);
      if (admin.role === 'manager' && target.role === 'manager' && !isSuperAdmin(admin)) return json({ error: 'مدیر نمی‌تواند حساب مدیر هم‌سطح را حذف کند' }, 403, req);
      // Revoke personal and official social credentials and any designations
      // created by this manager before removing the user account.
      db.prepare('DELETE FROM social_bot_credentials WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM social_official_publishers WHERE user_id = ? OR designated_by = ?').run(id, id);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      // Check if the suggestion box is enabled.
      const sgSettings = readSuggestionsSettings();
      if (!sgSettings.enabled) return json({ error: 'ثبت پیشنهاد فعلاً توسط مدیر غیرفعال شده است' }, 403, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return permissionFailure(req, 'احراز هویت لازم است');
      const sgSettings = readSuggestionsSettings();
      // Super admin can always view. Admins with manage_users can view only
      // if the manager has allowed it.
      if (!user.is_super_admin) {
        if (!sgSettings.adminViewAllowed) return permissionFailure(req, 'مشاهده پیام‌های کاربران در حال حاضر فقط برای مدیر سیستم مجاز است');
        if (!hasPermission(user, 'manage_users')) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      }
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return permissionFailure(req, 'احراز هویت لازم است');
      const sgSettings = readSuggestionsSettings();
      if (!user.is_super_admin) {
        if (!sgSettings.adminViewAllowed) return permissionFailure(req, 'مدیریت پیام‌های کاربران در حال حاضر فقط برای مدیر سیستم مجاز است');
        if (!hasPermission(user, 'manage_users')) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      }
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(user, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
function getUserByUsername(username) { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); }
function getUserByToken(token) {
  const row = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, nowSec());
  return row ? getUserById(row.user_id) : null;
}
function createSession(userId) {
  const token = genToken();
  db.prepare('INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)').run(token, userId, nowSec(), nowSec() + 7 * 86400);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
function getTokenFromRequest(req) {
  const auth = req.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

// === Activity Log — records who did what, when ===
function logActivity(user, action, targetType, targetId, details) {
  try {
    db.prepare('INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.username, action, targetType, String(targetId || ''), String(details || ''), nowSec());
  } catch(e) { /* non-critical */ }
}

// === Permission helpers ===
function isSuperAdmin(user) {
  return user && !!user.is_super_admin;
}

// All permission keys and their default roles (what each role CAN do by default).
const ALL_PERMISSIONS = {
  manage_users:     ['admin'],           // create/list/update/delete users
  create_admins:    ['admin'],           // create new admin-role users
  suspend_users:    ['admin'],           // suspend/activate users
  add_shows:        ['admin', 'editor'], // add new programs
  edit_shows:       ['admin', 'editor'], // edit existing programs
  delete_shows:     ['admin'],           // delete programs
  manage_genres:    ['admin'],           // add/edit/delete custom genres
  manage_settings:  ['admin'],           // change server URL, report settings
  view_activity:    ['admin'],           // view activity log
  view_user_phone:  ['admin'],           // view users' phone numbers (explicitly granted by super admin)
  export_reports:   ['admin', 'editor'], // export PDF/Excel
};

// Parse a user's permissions string into a Set of granted permissions.
// Super admins have ALL permissions.
// Regular admins have ALL permissions by default UNLESS the super admin has
// explicitly set a custom permissions string (non-empty) — in which case
// only the stored permissions are granted.
// Editors have: add_shows, edit_shows, export_reports.
// Viewers have: none.
function getUserPermissions(user) {
  if (!user) return new Set();
  if (isSuperAdmin(user)) return new Set(Object.keys(ALL_PERMISSIONS));
  
  // If user has a custom permissions string stored, use ONLY those.
  const storedPerms = (user.permissions || '').trim();
  if (storedPerms === 'NONE') {
    // Explicitly revoked all permissions
    return new Set();
  }
  if (storedPerms) {
    return new Set(storedPerms.split(',').filter(p => ALL_PERMISSIONS[p]));
  }
  
  // No custom permissions — use role-based defaults.
  if (user.role === 'admin') return new Set(Object.keys(ALL_PERMISSIONS).filter(p => p !== 'view_user_phone'));
  if (user.role === 'editor') return new Set(['add_shows', 'edit_shows', 'export_reports']);
  return new Set();
}

// Check if a user has a specific permission.
function hasPermission(user, perm) {
  return getUserPermissions(user).has(perm);
}

// Require a specific permission (not just a role).
function requirePermission(req, perm) {
  const user = requireUser(req);
  if (!user || user.must_change_password) return null;
  if (!hasPermission(user, perm)) return null;
  return user;
}

// Distinguish missing/invalid authentication (401) from insufficient privilege (403).
function permissionFailure(req, message = 'Forbidden') {
  const user = requireUser(req);
  if (!user) return json({ error: 'Unauthorized' }, 401, req);
  if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
  return json({ error: message }, 403, req);
}

function requireUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  const user = getUserByToken(token);
  // Block suspended/inactive users from all API access
  if (user && user.is_active === 0) return null;
  return user;
}
function requireRole(req, roles) {
  const user = requireUser(req);
  if (!user || user.must_change_password || !roles.includes(user.role)) return null;
  return user;
}

function sha256(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }

// ---------------------------------------------------------------------------
// Password hashing — scrypt (OWASP-recommended, built into Node/Bun crypto)
// ---------------------------------------------------------------------------
// MIGRATION (per audit: SHA-256 is a fast hash vulnerable to GPU brute-force):
//   New passwords are hashed with scrypt (N=2^15, r=8, p=1, 32-byte key,
//   16-byte salt) and stored as:
//       scrypt$N$r$p$<salt-hex>$<hash-hex>
//   Old formats are still VERIFIED transparently so no user is locked out:
//       <salt-hex>$<sha256-hex>        (salted SHA-256 — previous format)
//       <plain-sha256-hex>             (no '$' — the very first seed format)
//   Transparent upgrade: when a user logs in with an old-format hash and the
//   password verifies, we re-hash with scrypt and persist immediately, so
//   every account migrates itself on first login without any user action.
//
// scrypt params (OWASP Password Storage Cheat Sheet, current guidance):
// scrypt is the OWASP fallback when Argon2id is unavailable, with the
// MINIMUM configuration N=2^17, r=8, p=1 (128 MiB working memory per hash).
// The previous N=2^15 (32 MiB) was BELOW that minimum and has been raised.
// Hashes are self-describing (scrypt$N$r$p$salt$key) so old scrypt$32768$
// hashes keep verifying with their stored params and transparently upgrade
// on login (same mechanism as the SHA-256 → scrypt migration).
// NOTE: Node errors when maxmem <= 128*N*r; N=2^17/r=8 needs exactly 128 MiB,
// so maxmem must be strictly larger — we set 256 MB. Bun's bundled OpenSSL
// defaults to maxmem=32MB, which would fail with MEMORY_LIMIT_EXCEEDED.
// DECISION (integration of PR #9): kept ASYNC scrypt with the bounded
// concurrency semaphore — PR #9's synchronous PBKDF2 (600k iterations)
// would block the event loop for ~150-250 ms per login, stalling every
// concurrent API request. OWASP accepts scrypt (N=2^17, r=8, p=1) as the
// fallback when Argon2id is unavailable, so there is no operational reason
// to migrate. Legacy SHA-256 hashes still verify (constant-time) and
// transparently upgrade to scrypt on successful login.
const SCRYPT_N = Math.pow(2, 17);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024; // 256 MB

// Promisified scrypt runs on the libuv thread pool instead of blocking the
// JS event loop. Benchmark on the dev machine: scryptSync stalls EVERY
// concurrent API request for ~60-75 ms per hash at N=2^15 (~250 ms at
// N=2^17); the async form never blocks the loop and gives thread-pool
// parallelism for concurrent logins.
const scryptAsync = promisify(scrypt);

// Semaphore: cap concurrent scrypt operations so the 128 MiB/hash working
// set stays bounded (3 concurrent → ≤384 MiB transient) even under a flood
// of pre-rate-limit login attempts with spoofed X-Forwarded-For IPs.
const SCRYPT_MAX_CONCURRENT = 3;
let scryptActive = 0;
const scryptQueue = [];
function acquireScryptSlot() {
  if (scryptActive < SCRYPT_MAX_CONCURRENT) { scryptActive++; return Promise.resolve(); }
  return new Promise(res => scryptQueue.push(res));
}
function releaseScryptSlot() {
  const next = scryptQueue.shift();
  if (next) next(); // hand the slot directly to the queued waiter
  else scryptActive--;
}
async function runScrypt(password, salt, keylen, params) {
  await acquireScryptSlot();
  try { return await scryptAsync(password, salt, keylen, params); }
  finally { releaseScryptSlot(); }
}

// Constant-time comparison of two hex strings (from PR #9). Guards format
// first so malformed stored hashes fail closed instead of throwing.
function constantTimeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })).toString('hex');
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key}`;
}

// Returns true if the stored hash uses the modern scrypt format.
function isScryptHash(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

async function verifyPassword(password, stored) {
  try {
    if (isScryptHash(stored)) {
      // Format: scrypt$N$r$p$<salt>$<key> — params come from the stored
      // hash itself, so old N=2^15 hashes verify unchanged (and upgrade).
      const [, nStr, rStr, pStr, salt, key] = stored.split('$');
      const derived = (await runScrypt(password, salt, SCRYPT_KEYLEN, {
        N: parseInt(nStr, 10), r: parseInt(rStr, 10), p: parseInt(pStr, 10),
        maxmem: SCRYPT_MAXMEM,
      })).toString('hex');
      // constant-time comparison
      if (key.length !== derived.length) return false;
      return timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    }
    if (stored.includes('$')) {
      // Legacy salted SHA-256: <salt>$<hash> (exactly two segments — adopt
      // PR #9's strict format validation so malformed hashes fail closed).
      const [salt, expected, ...extra] = stored.split('$');
      if (extra.length || !salt || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
      return constantTimeHexEqual(sha256(salt + password), expected);
    }
    // Very legacy unsalted SHA-256 (seed format) — constant-time comparison.
    return constantTimeHexEqual(sha256(password), stored);
  } catch {
    return false;
  }
}

// Re-hash a verified legacy password with scrypt and persist it.
// Called right after a successful login where the stored hash was NOT
// scrypt — so accounts silently upgrade to the modern format on login.
async function upgradePasswordHash(userId, password, stored) {
  if (isScryptHash(stored)) return; // already modern, nothing to do
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), userId);
    console.log(`[security] upgraded password hash to scrypt for user id=${userId}`);
  } catch (e) {
    console.warn(`[security] failed to upgrade password hash for user ${userId}: ${e.message}`);
  }
}
function genToken() { return randomBytes(32).toString('hex'); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function normalizeClientAddress(value) {
  let address = String(value || '').trim();
  if (!address) return '';
  if (address.startsWith('[')) address = address.slice(1, address.indexOf(']') > 0 ? address.indexOf(']') : undefined);
  if (/^::ffff:/i.test(address)) address = address.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.replace(/:\d+$/, '');
  return address.toLowerCase();
}

// Forwarded client-IP headers are untrusted unless the direct TCP peer is
// explicitly listed in BANKRESANEH_TRUSTED_PROXIES (comma-separated exact IPs).
// This prevents a public caller from changing its lockout key with X-Forwarded-For.
function getClientIP(req, server) {
  const peer = normalizeClientAddress(server?.requestIP?.(req)?.address);
  if (!peer) return 'unknown';
  const trustedProxies = new Set(
    String(process.env.BANKRESANEH_TRUSTED_PROXIES || '')
      .split(',')
      .map(normalizeClientAddress)
      .filter(Boolean)
  );
  if (!trustedProxies.has(peer)) return peer;
  const forwarded = req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip');
  const candidate = normalizeClientAddress(forwarded?.split(',')[0]);
  return candidate || peer;
}

// ---------------------------------------------------------------------------
// Login rate limiting
// FIXED (audit finding): the previous checkRateLimit deleted the entry
// whenever now > entry.blockedUntil — but blockedUntil starts at 0, so the
// FIRST check after any failure wiped the accumulated count. The counter
// never passed 1, so the 5-attempt lockout NEVER fired (brute-force
// protection was inert). New logic: failures accumulate inside a 15-minute
// window; reaching 5 blocks the IP for 3 minutes; after the block (or the
// window) expires the entry is reset. A periodic sweep prunes stale entries
// so expired IP lockout records do not accumulate indefinitely.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_SEC = 900;   // 15 min failure-counting window
const LOGIN_BLOCK_SEC = 180;    // 3 min lockout after 5 failures
const loginRateLimitKey = (ip) => createHash('sha256').update(String(ip)).digest('hex');

function checkRateLimit(ip) {
  const key = loginRateLimitKey(ip);
  const entry = db.prepare(
    'SELECT failure_count, first_attempt, blocked_until FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  if (!entry) return { ok: true };

  const now = nowSec();
  if (entry.blocked_until > 0) {
    if (now < entry.blocked_until) {
      return { ok: false, retryAfter: entry.blocked_until - now };
    }
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
    return { ok: true };
  }
  if (now - entry.first_attempt > LOGIN_WINDOW_SEC) {
    db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(key);
  }
  return { ok: true };
}

const persistFailedLogin = db.transaction((key, now) => {
  const current = db.prepare(
    'SELECT failure_count, first_attempt FROM login_rate_limits WHERE ip_hash = ?'
  ).get(key);
  const expired = !current || now - current.first_attempt > LOGIN_WINDOW_SEC;
  const firstAttempt = expired ? now : current.first_attempt;
  const failureCount = expired ? 1 : current.failure_count + 1;
  const blockedUntil = failureCount >= LOGIN_MAX_FAILS ? now + LOGIN_BLOCK_SEC : 0;
  db.prepare(`
    INSERT INTO login_rate_limits (ip_hash, failure_count, first_attempt, blocked_until)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip_hash) DO UPDATE SET
      failure_count = excluded.failure_count,
      first_attempt = excluded.first_attempt,
      blocked_until = excluded.blocked_until
  `).run(key, failureCount, firstAttempt, blockedUntil);
});

function recordFailedAttempt(ip) {
  persistFailedLogin(loginRateLimitKey(ip), nowSec());
}

function clearRateLimit(ip) {
  db.prepare('DELETE FROM login_rate_limits WHERE ip_hash = ?').run(loginRateLimitKey(ip));
}

// Prune expired rows periodically; active lockouts survive process restarts.
setInterval(() => {
  try {
    const now = nowSec();
    db.prepare(`
      DELETE FROM login_rate_limits
      WHERE (blocked_until > 0 AND blocked_until <= ?)
         OR (blocked_until = 0 AND first_attempt < ?)
    `).run(now, now - LOGIN_WINDOW_SEC);
  } catch { /* never let cleanup crash the server */ }
}, 60_000);

// ---------------------------------------------------------------------------
// Seed default admin + shows
// ---------------------------------------------------------------------------
async function seedDefaultAdmin() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  const defaultAdmin = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get('admin');
  const stillUsingPublicDefault = !!defaultAdmin && defaultAdmin.password_hash === sha256('admin');
  const needsInitialCredential = existing.c === 0 || stillUsingPublicDefault;

  // Never expose the well-known admin/admin credential on a non-loopback server.
  if (!IS_LOOPBACK_HOST && needsInitialCredential && INITIAL_ADMIN_PASSWORD.length < 12) {
    throw new Error('Remote API bootstrap requires BANKRESANEH_ADMIN_PASSWORD with at least 12 characters; refusing public default admin credentials.');
  }

  if (existing.c === 0) {
    const initialHash = IS_LOOPBACK_HOST ? sha256('admin') : await hashPassword(INITIAL_ADMIN_PASSWORD);
    db.prepare('INSERT INTO users (username, password_hash, role, name, must_change_password) VALUES (?, ?, ?, ?, 1)')
      .run('admin', initialHash, 'admin', 'مدیر سیستم');
    console.log('[seed] created default admin; password change is required at first login');
  } else if (stillUsingPublicDefault) {
    if (!IS_LOOPBACK_HOST) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
        .run(await hashPassword(INITIAL_ADMIN_PASSWORD), defaultAdmin.id);
      console.log('[security] replaced public default admin credential using BANKRESANEH_ADMIN_PASSWORD');
    } else {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(defaultAdmin.id);
    }
  }
}
function seedShows() {
  const candidates = [
    process.env.BANKRESANEH_SEED_PATH,
    resolve(import.meta.dir, 'talk-shows-data.json'),
    resolve(import.meta.dir, '../../public/talk-shows-data.json'),
    resolve(import.meta.dir, '../../../public/talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'api-service', 'talk-shows-data.json'),
    resolve(process.resourcesPath || '', 'next-service-dist', 'public', 'talk-shows-data.json'),
  ].filter(Boolean);
  let jsonPath = null;
  for (const p of candidates) {
    if (existsSync(p)) { jsonPath = p; break; }
  }
  if (!jsonPath) {
    console.warn('[seed] talk-shows-data.json not found — skipping shows seed');
    return;
  }
  console.log(`[seed] loading shows from ${jsonPath}`);
  let shows;
  try { shows = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) {
    console.warn('[seed] failed to parse:', e.message); return;
  }
  if (!Array.isArray(shows)) { console.warn('[seed] expected array'); return; }
  const metadataMigrationId = 'legacy-show-metadata-v1';
  const metadataMigration = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(metadataMigrationId);
  if (!metadataMigration) {
    let migrated = 0;
    const read = db.prepare('SELECT country, tags, is_film, decor_included FROM shows WHERE num = ?');
    const update = db.prepare('UPDATE shows SET country = ?, tags = ?, is_film = ?, decor_included = ? WHERE num = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const current = read.get(num);
        if (!current) continue;
        let country = current.country || '';
        let tags = current.tags || '[]';
        let isFilm = Number(current.is_film) || 0;
        let decorIncluded = current.decor_included == null ? null : Number(current.decor_included);
        let changed = false;
        if (!country && typeof show.country === 'string' && show.country.trim()) {
          country = show.country.trim(); changed = true;
        }
        if ((!tags || tags === '[]') && Array.isArray(show.tags) && show.tags.length) {
          tags = JSON.stringify(show.tags); changed = true;
        }
        if (!isFilm && show.isFilm === true) { isFilm = 1; changed = true; }
        if (decorIncluded === null && typeof show.decorIncluded === 'boolean') {
          decorIncluded = show.decorIncluded ? 1 : 0; changed = true;
        }
        if (changed) { update.run(country, tags, isFilm, decorIncluded, num); migrated++; }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(metadataMigrationId, nowSec());
      db.exec('COMMIT');
      console.log(`[migration] backfilled legacy metadata for ${migrated} existing shows`);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const seedBaselineId = 'seed-baseline-v1';
  const seedBaseline = db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(seedBaselineId);
  const hasSeeded = db.prepare('SELECT 1 FROM seeded_shows WHERE num = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)');
  const insertShow = db.prepare(`INSERT OR IGNORE INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`);
  let inserted = 0;
  let marked = 0;

  const seedTx = db.transaction(() => {
    if (!seedBaseline) {
      const currentShowCount = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
      const isExistingArchive = databaseExistedBeforeOpen && (databaseHadUsersBeforeStartup || currentShowCount > 0);
      if (isExistingArchive) {
        // Existing DB is authoritative. Mark every current record plus the
        // bundled baseline as considered, so neither deleted seeded records
        // nor previously user-added records can be resurrected by later seed updates.
        const existingNums = db.prepare('SELECT num FROM shows').all();
        for (const row of existingNums) {
          const num = Number(row.num);
          if (Number.isSafeInteger(num) && num > 0 && !hasSeeded.get(num)) {
            markSeeded.run(num); marked++;
          }
        }
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (!hasSeeded.get(num)) { markSeeded.run(num); marked++; }
        }
      } else {
        // New installation: seed every bundled record and remember its ID.
        for (const show of shows) {
          const num = Number(show?.num);
          if (!Number.isSafeInteger(num) || num < 1) continue;
          if (hasSeeded.get(num)) continue;
          try {
            insertShow.run(...showToValues({ ...show, num }));
            markSeeded.run(num);
            inserted++;
          } catch (error) {
            console.warn(`[seed] failed to insert show num=${num}:`, error.message);
          }
        }
      }
      db.prepare('INSERT INTO app_migrations (id, applied_at) VALUES (?, ?)').run(seedBaselineId, nowSec());
    } else {
      // Future bundled data additions are inserted once by stable show ID.
      // A deleted seeded record remains marked and is never resurrected.
      for (const show of shows) {
        const num = Number(show?.num);
        if (!Number.isSafeInteger(num) || num < 1 || hasSeeded.get(num)) continue;
        try {
          insertShow.run(...showToValues({ ...show, num }));
          markSeeded.run(num);
          inserted++;
        } catch (error) {
          console.warn(`[seed] failed to insert new show num=${num}:`, error.message);
        }
      }
    }
  });
  seedTx();
  const total = db.prepare('SELECT COUNT(*) AS c FROM shows').get().c;
  console.log(`[seed] baseline handled; inserted ${inserted}, marked ${marked}; archive now has ${total} shows`);
}

// Capture whether this was an established user database before the
// default admin bootstrap creates a user in a genuinely fresh database.
const databaseHadUsersBeforeStartup = (db.prepare('SELECT COUNT(*) AS c FROM users').get()?.c || 0) > 0;
await seedDefaultAdmin();
seedShows();

// Mark the first user (id=1) as super admin — cannot be deleted or demoted.
// Runs AFTER seeding so the row exists. Safe to call on every startup (idempotent).
try {
  db.prepare("UPDATE users SET is_super_admin = 1, role = 'admin' WHERE id = 1").run();
} catch(e) { console.warn('[seed] failed to mark super admin:', e.message); }

// ---------------------------------------------------------------------------
// Bun server
// ---------------------------------------------------------------------------
const server = Bun.serve({
  // Bound every request globally while allowing the documented 200 MiB video
  // input plus multipart framing. Individual image/video routes enforce tighter
  // per-file limits after parsing; this ceiling also protects chunked requests.
  maxRequestBodySize: 220 * 1024 * 1024,
  port: PORT,
  // Default to loopback (127.0.0.1) for security: the API service owns auth,
  // sessions, and the database, so it must not be exposed to the network by
  // default. Public deployments must explicitly opt-in via BANKRESANEH_HOST=0.0.0.0
  // (plus HTTPS, CORS allow-list, and a changed admin password).
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') return corsOptions(req);

    // Private readiness handshake: prevents mistaking another local service for this API.
    if (pathname === '/api/internal/ready' && method === 'GET') {
      if (!process.env.BANKRESANEH_STARTUP_TOKEN || req.headers.get('x-bankresaneh-startup-token') !== process.env.BANKRESANEH_STARTUP_TOKEN) {
        return json({ error: 'Not Found' }, 404, req);
      }
      return json({ status: 'ready' }, req);
    }

    // ----- Health -----
    if (pathname === '/api/health' && method === 'GET') {
      const showsCount = db.prepare('SELECT COUNT(*) AS count FROM shows').get()?.count || 0;
      return json({ status: 'ok', time: nowSec(), showsCount }, req);
    }

    if (pathname === '/api/rate-limit/translate' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'مجوز ترجمه ندارید');
      const now = nowSec();
      const resetAt = now + 60;
      db.exec(`CREATE TABLE IF NOT EXISTS translation_rate_buckets (
        user_id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      )`);
      // A single SQLite upsert makes the per-user increment atomic across
      // concurrent requests and survives API/Next process restarts.
      db.prepare(`
        INSERT INTO translation_rate_buckets (user_id, count, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          count = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN 1
            WHEN translation_rate_buckets.count < 11 THEN translation_rate_buckets.count + 1
            ELSE translation_rate_buckets.count
          END,
          reset_at = CASE
            WHEN translation_rate_buckets.reset_at <= ? THEN excluded.reset_at
            ELSE translation_rate_buckets.reset_at
          END
      `).run(user.id, resetAt, now, now);
      const bucket = db.prepare('SELECT count, reset_at FROM translation_rate_buckets WHERE user_id = ?').get(user.id);
      if (bucket && bucket.count > 10) {
        const retryAfter = Math.max(1, bucket.reset_at - now);
        const response = json({ error: `محدودیت ترجمه: ${retryAfter} ثانیه صبر کنید` }, 429, req);
        response.headers.set('Retry-After', String(retryAfter));
        return response;
      }
      return json({ ok: true, remaining: Math.max(0, 10 - (bucket?.count || 0)) }, req);
    }

    // ----- Shared report defaults and logo (stored with the selected API backend) -----
    if (pathname === '/api/settings/report' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      if (user.must_change_password) return json({ error: 'Password change required' }, 403, req);
      let saved = {};
      try { if (existsSync(REPORT_SETTINGS_FILE)) saved = JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')); } catch {}
      return json({ ...DEFAULT_REPORT_SETTINGS, ...saved }, req);
    }

    if (pathname === '/api/settings/report' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند متن و تنظیمات پیش‌فرض گزارش را تغییر دهد');
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: 'بدنه درخواست معتبر نیست' }, 400, req); }
      let current = { ...DEFAULT_REPORT_SETTINGS };
      try { if (existsSync(REPORT_SETTINGS_FILE)) current = { ...current, ...JSON.parse(readFileSync(REPORT_SETTINGS_FILE, 'utf8')) }; } catch {}
      const next = {
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 180) : current.title,
        subtitle: typeof body.subtitle === 'string' && body.subtitle.trim() ? body.subtitle.trim().slice(0, 240) : current.subtitle,
        organization: typeof body.organization === 'string' && body.organization.trim() ? body.organization.trim().slice(0, 160) : current.organization,
        reportText: typeof body.reportText === 'string' ? body.reportText.trim().slice(0, 4000) : current.reportText,
        updatedAt: new Date().toISOString(),
      };
      try {
        const temporary = REPORT_SETTINGS_FILE + '.tmp';
        writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
        renameSync(temporary, REPORT_SETTINGS_FILE);
        return json({ ok: true, settings: next }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره تنظیمات گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'GET') {
      const user = requirePermission(req, 'export_reports') || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'دسترسی به لوگوی گزارش مجاز نیست');
      if (!existsSync(REPORT_LOGO_FILE) || !existsSync(REPORT_LOGO_META_FILE)) {
        return json({ ok: false, error: 'لوگوی سفارشی ثبت نشده است' }, 404, req);
      }
      try {
        const meta = JSON.parse(readFileSync(REPORT_LOGO_META_FILE, 'utf8'));
        const bytes = readFileSync(REPORT_LOGO_FILE);
        return new Response(bytes, { status: 200, headers: {
          'Content-Type': meta.contentType || 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store, max-age=0',
          'Access-Control-Allow-Origin': getCorsHeader(req),
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'X-Content-Type-Options': 'nosniff',
        }});
      } catch {
        return json({ ok: false, error: 'خواندن لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    if (pathname === '/api/settings/logo' && method === 'POST') {
      const user = requireRole(req, ['admin']) || requirePermission(req, 'manage_settings');
      if (!user) return permissionFailure(req, 'فقط مدیر سیستم یا مدیر دارای مجوز مدیریت تنظیمات می‌تواند لوگوی گزارش را تغییر دهد');
      try {
        const form = await req.formData();
        const file = form.get('file');
        if (!(file instanceof File) || file.size <= 0) return json({ ok: false, error: 'فایل تصویری ارسال نشده است' }, 400, req);
        if (file.size > 5 * 1024 * 1024) return json({ ok: false, error: 'حجم فایل بیش از ۵ مگابایت است' }, 413, req);
        const bytes = Buffer.from(await file.arrayBuffer());
        const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (!png && !jpeg) return json({ ok: false, error: 'فقط تصویر PNG یا JPEG معتبر پذیرفته می‌شود' }, 415, req);
        const contentType = png ? 'image/png' : 'image/jpeg';
        const temporary = REPORT_LOGO_FILE + '.tmp';
        writeFileSync(temporary, bytes);
        renameSync(temporary, REPORT_LOGO_FILE);
        writeFileSync(REPORT_LOGO_META_FILE, JSON.stringify({
          contentType,
          name: String(file.name || 'report-logo').replace(/[\\/\\0-\\x1f]/g, '_').slice(0, 120),
          updatedAt: new Date().toISOString(),
          size: bytes.length,
        }), 'utf8');
        return json({ ok: true, url: '/api/settings/logo', size: bytes.length }, req);
      } catch (error) {
        return json({ ok: false, error: 'ذخیره لوگوی گزارش ناموفق بود' }, 500, req);
      }
    }

    // ----- Shared custom genres -----
    if (pathname === '/api/genres' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const rows = db.prepare('SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa').all();
      return json({ genres: rows.map(g => ({
        id: g.id, nameFa: g.name_fa, name: g.name || g.name_fa,
        color: g.color, description: g.description || '', isActive: !!g.is_active,
        aliases: (() => { try { const value = JSON.parse(g.aliases || '[]'); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; } catch { return []; } })(),
      })) }, req);
    }

    if (pathname === '/api/genres' && method === 'POST') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر بسازند');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const id = String(body?.id || '').trim();
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      try {
        db.prepare('INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
          .run(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, nowSec(), nowSec());
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE')) return json({ error: 'شناسه ژانر تکراری است' }, 409, req);
        throw error;
      }
      logActivity(admin, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"');
      return json({ genre: { id, nameFa, name, color, description, aliases } }, req);
    }

    if (pathname === '/api/genres' && method === 'PUT') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر ویرایش کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nameFa = String(body?.nameFa || '').trim();
      const name = String(body?.name || nameFa).trim();
      const color = String(body?.color || '#0d7c4a').trim();
      const description = String(body?.description || '').trim();
      const aliases = Array.isArray(body?.aliases) ? [...new Set(body.aliases.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 80))].slice(0, 20) : [];
      if (!nameFa || nameFa.length > 80 || name.length > 80 ||
          !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) {
        return json({ error: 'اطلاعات ژانر معتبر نیست' }, 400, req);
      }
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      const oldName = target.name_fa;
      let oldLabels = [oldName];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let migratedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (oldLabels.some(label => normalizeCatalogValue(label) !== normalizeCatalogValue(nameFa))) {
          const rows = db.prepare('SELECT num, category FROM shows').all();
          const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
          for (const row of rows) {
            let nextCategory = row.category;
            for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
            if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); migratedCount++; }
          }
        }
        db.prepare('UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(nameFa, name, color, description, JSON.stringify(aliases), admin.id, nowSec(), id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'update_genre', 'genre', id, 'Updated genre "' + oldName + '" → "' + nameFa + '"; migrated ' + migratedCount + ' shows');
      return json({ genre: { id, nameFa, name, color, description, aliases, isActive: true }, migratedCount }, req);
    }

    if (pathname === '/api/genres' && method === 'DELETE') {
      const admin = requireRole(req, ['admin']);
      if (!admin) return permissionFailure(req, 'فقط مدیران می‌توانند ژانر حذف کنند');
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json({ error: 'شناسه ژانر نامعتبر است' }, 400, req);
      const target = db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ?').get(id);
      if (!target) return json({ error: 'ژانر یافت نشد' }, 404, req);
      let oldLabels = [target.name_fa];
      try {
        const storedAliases = JSON.parse(target.aliases || '[]');
        if (Array.isArray(storedAliases)) oldLabels.push(...storedAliases.filter(value => typeof value === 'string'));
      } catch {}
      oldLabels = [...new Set(oldLabels.map(value => String(value || '').trim()).filter(Boolean))];
      let clearedCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = db.prepare('SELECT num, category FROM shows').all();
        const updateShowCategory = db.prepare('UPDATE shows SET category = ? WHERE num = ?');
        for (const row of rows) {
          let nextCategory = row.category;
          for (const label of oldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
          if (nextCategory !== row.category) { updateShowCategory.run(nextCategory, row.num); clearedCount++; }
        }
        db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
          .run(admin.id, nowSec(), id);
        // The decor genre is backed by an explicit boolean, not category text.
        // Deactivating it must clear that classification for every existing show.
        if (id === 'decor') {
          const result = db.prepare('UPDATE shows SET decor_included = 0 WHERE decor_included = 1').run();
          clearedCount += result.changes || 0;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      logActivity(admin, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories');
      return json({ success: true, affectedShows: clearedCount }, req);
    }

    // ----- Image serving -----
    // ----- Shared genre file attachments (admin/editor upload, all users download) -----
    const genreFileMatch = pathname.match(/^\/api\/genres\/([a-zA-Z0-9_-]{1,64})\/file$/);
    if (genreFileMatch && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return permissionFailure(req, 'برای دریافت فایل وارد شوید');
      const genreId = genreFileMatch[1];
      const file = db.prepare('SELECT file_name, mime_type, data, size, updated_at FROM genre_files WHERE genre_id = ?').get(genreId);
      if (!file) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);

      if (url.searchParams.get('download') !== '1') {
        return json({
          name: file.file_name,
          type: file.mime_type,
          size: file.size,
          updatedAt: file.updated_at,
        }, req);
      }

      const bytes = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
      const origin = getCorsHeader(req);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': file.mime_type,
          'Content-Length': String(file.size),
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file_name),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-BankResaneh-Api-Base',
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Access-Control-Allow-Credentials': 'true',
        },
      });
    }

    if (genreFileMatch && method === 'POST') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر بارگذاری کند');
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایلی برای بارگذاری انتخاب نشده است' }, 400, req);
      }
      if (file.size < 1 || file.size > 5 * 1024 * 1024) {
        return json({ error: 'حجم فایل باید حداکثر ۵ مگابایت باشد' }, 413, req);
      }
      const rawName = String(file.name || 'attachment');
      const fileName = Array.from(rawName, char => {
        const code = char.charCodeAt(0);
        return char === '/' || char === String.fromCharCode(92) || char === '"' || code < 32 ? '_' : char;
      }).join('').slice(0, 180);
      const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
      const mimeByExtension = {
        '.pdf': 'application/pdf',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
      };
      const mimeType = mimeByExtension[extension];
      if (!mimeType) return json({ error: 'فقط فایل‌های PDF، Excel و CSV مجاز هستند' }, 415, req);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const genreId = genreFileMatch[1];
      db.prepare(`
        INSERT INTO genre_files (genre_id, file_name, mime_type, data, size, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genre_id) DO UPDATE SET
          file_name = excluded.file_name,
          mime_type = excluded.mime_type,
          data = excluded.data,
          size = excluded.size,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(genreId, fileName, mimeType, bytes, bytes.byteLength, user.id, nowSec());
      logActivity(user, 'upload_genre_file', 'genre', genreId, 'Uploaded ' + fileName);
      return json({ success: true, name: fileName, type: mimeType, size: bytes.byteLength }, req);
    }

    if (genreFileMatch && method === 'DELETE') {
      const user = requireRole(req, ['admin', 'editor']);
      if (!user) return permissionFailure(req, 'فقط مدیر یا ویراستار می‌تواند فایل ژانر را حذف کند');
      const result = db.prepare('DELETE FROM genre_files WHERE genre_id = ?').run(genreFileMatch[1]);
      if (!result.changes) return json({ error: 'فایلی برای این ژانر ثبت نشده است' }, 404, req);
      logActivity(user, 'delete_genre_file', 'genre', genreFileMatch[1], 'Deleted genre attachment');
      return json({ success: true }, req);
    }

    if (pathname.startsWith('/api/image/') && method === 'GET') {
      const numStr = pathname.slice('/api/image/'.length).split('/')[0];
      const num = parseInt(numStr, 10);
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      const row = db.prepare('SELECT image_data, image_mime FROM shows WHERE num = ?').get(num);
      if (!row || !row.image_data) return json({ error: 'no image for show ' + num }, 404, req);
      const origin = req.headers.get('origin') || '';
      const corsOrigin = isAllowedOrigin(origin) ? origin : '*';
      return new Response(new Uint8Array(row.image_data), {
        status: 200,
        headers: {
          'Content-Type': row.image_mime || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ----- Authenticated safe image import (Wikipedia/IMDb/direct image URL) -----
    if (pathname === '/api/import-image' && method === 'POST') {
      const user = requirePermission(req, 'add_shows') || requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'دسترسی غیرمجاز — نیاز به دسترسی افزودن یا ویرایش برنامه');
      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
        if (declaredUploadBytes > 26 * 1024 * 1024) return json({ error: 'حجم درخواست تصویر بیشتر از حد مجاز است' }, 413, req);
        let form;
        try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری تصویر نامعتبر است' }, 400, req); }
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
          return json({ error: 'فایل تصویر انتخاب نشده است' }, 400, req);
        }
        const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'jp2', 'jxl']);
        if (!(String(file.type || '').toLowerCase().startsWith('image/') || supportedExtensions.has(extension))) {
          return json({ error: 'نوع فایل تصویر پشتیبانی نمی‌شود' }, 415, req);
        }
        if (file.size < 1 || file.size > 25 * 1024 * 1024) {
          return json({ error: 'حجم تصویر اولیه باید حداکثر ۲۵ مگابایت باشد' }, 413, req);
        }
        try {
          const output = await optimizeImageBuffer(Buffer.from(await file.arrayBuffer()));
          logActivity(user, 'import_image_upload', 'image', String(file.name || 'uploaded image').slice(0, 120),
            'Optimized to WebP (' + output.length + ' bytes)');
          return json({ dataUrl: 'data:image/webp;base64,' + output.toString('base64'), size: output.length }, 200, req);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('2 MiB')) return json({ error: 'حجم تصویر پس از بهینه‌سازی هنوز زیاد است' }, 413, req);
          return json({ error: 'فایل تصویر معتبر یا قابل پردازش نیست؛ فرمت را بررسی کنید' }, 415, req);
        }
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'درخواست تصویر نامعتبر است' }, 400, req); }
      const result = await importImageFromUrl(body?.url);
      return json(result.body, result.status, req);
    }

    // ----- Authenticated server-side video trim and MP4 transcode -----
    if (pathname === '/api/video/transcode' && method === 'POST') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش و پردازش ویدیو را ندارید');
      const declaredUploadBytes = Number(req.headers.get('content-length') || 0);
      if (declaredUploadBytes > 210 * 1024 * 1024) return json({ error: 'حجم درخواست ویدئو بیشتر از حد مجاز است' }, 413, req);
      let form;
      try { form = await req.formData(); } catch { return json({ error: 'فرم بارگذاری ویدیو نامعتبر است' }, 400, req); }
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || typeof file.size !== 'number') {
        return json({ error: 'فایل ویدیو انتخاب نشده است' }, 400, req);
      }
      const extension = String(file.name || '').split('.').pop()?.toLowerCase() || '';
      const supportedExtensions = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpeg', 'mpg', '3gp', 'ts', 'flv', 'wmv']);
      if (!(String(file.type || '').toLowerCase().startsWith('video/') || supportedExtensions.has(extension))) {
        return json({ error: 'نوع فایل ویدیو پشتیبانی نمی‌شود' }, 415, req);
      }
      if (file.size < 1 || file.size > VIDEO_TRANSCODE_LIMITS.maxInputBytes) {
        return json({ error: 'حجم فایل ورودی باید حداکثر ۲۰۰ مگابایت باشد' }, 413, req);
      }
      const startSeconds = Number(form.get('start'));
      const endSeconds = Number(form.get('end'));
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
          startSeconds < 0 || endSeconds <= startSeconds ||
          endSeconds - startSeconds > VIDEO_TRANSCODE_LIMITS.maxClipSeconds) {
        return json({ error: 'بازه برش باید معتبر و حداکثر ۳۰ ثانیه باشد' }, 400, req);
      }
      try {
        const output = await transcodeVideoToMp4(file, startSeconds, endSeconds);
        logActivity(user, 'transcode_video', 'video', String(file.name || 'uploaded video').slice(0, 120),
          'Created H.264/AAC MP4 clip (' + (endSeconds - startSeconds).toFixed(1) + ' seconds)');
        return json({
          dataUrl: 'data:video/mp4;base64,' + output.toString('base64'),
          mime: 'video/mp4',
          size: output.length,
          duration: Number((endSeconds - startSeconds).toFixed(3)),
        }, 200, req);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Video conversion failed';
        if (message.includes('larger than 8 MiB')) return json({ error: 'حجم خروجی MP4 بیشتر از ۸ مگابایت است؛ بازه کوتاه‌تری انتخاب کنید' }, 413, req);
        if (message.includes('180-second')) return json({ error: 'پردازش ویدیو بیش از سه دقیقه طول کشید؛ فایل سبک‌تر یا بازه کوتاه‌تری انتخاب کنید' }, 504, req);
        console.error('[video-transcode] conversion failed:', message.slice(0, 1400));
        return json({ error: 'تبدیل ویدیو به MP4 ناموفق بود؛ سلامت فایل و پشتیبانی کدک ورودی را بررسی کنید' }, 422, req);
      }
    }

    // ----- Fetch image from Wikipedia ONLY (exact show decor photos) -----
    // Per user requirement: do NOT use IMDb/OMDb (returns movie posters, not decor).
    // Search Wikipedia for the EXACT show name, prefer TV series/program pages,
    // and only accept images from wikimedia.org (Wikipedia's official image host).
    if (pathname === '/api/fetch-image' && method === 'POST') {
      const authUser = requirePermission(req, 'edit_shows');
      if (!authUser) return permissionFailure(req, 'شما اجازه ویرایش برنامه‌ها را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const num = parseInt(body?.num, 10);
      const wikiUrl = String(body?.wikipedia || '');
      const showName = String(body?.name || '');
      if (!Number.isFinite(num) || num < 1) return json({ error: 'invalid show number' }, 400, req);
      if (!showName && !wikiUrl) return json({ error: 'show name or wikipedia URL required' }, 400, req);

      const UA = 'BankResaneh/2.0 (contact@bankrasaneh.ir)';
      async function fetchRetry(url, opts = {}, retries = 2) {
        for (let i = 0; i <= retries; i++) {
          try { const r = await fetch(url, opts); if (r.ok) return r; if (r.status === 429) { await new Promise(x=>setTimeout(x,3000*(i+1))); continue; } if (r.status === 404) return r; }
          catch(e) { if (i === retries) throw e; await new Promise(x=>setTimeout(x,1500)); }
        }
        return null;
      }
      // Normalize the search query: strip parenthetical disambiguators, collapse spaces.
      function cleanQ(s) { return (s||'').replace(/[?!]+$/,'').replace(/\(.*?\)/g,' ').replace(/[\u2013\u2014-]/g,' ').replace(/\s+/g,' ').trim(); }

      let imageUrl = null, source = '';

      // Step 1: If the user supplied a Wikipedia URL, use it directly (most accurate).
      if (wikiUrl) {
        // Extract the page title from the URL: /wiki/Page_Title or ?search=...
        let pageTitle = '';
        try {
          const u = new URL(wikiUrl);
          if (u.pathname.startsWith('/wiki/')) {
            pageTitle = decodeURIComponent(u.pathname.slice('/wiki/'.length).replace(/_/g, ' '));
          } else if (u.searchParams.get('search')) {
            pageTitle = u.searchParams.get('search');
          }
        } catch {}
        if (pageTitle) {
          // Try both en and fa Wikipedia REST API for the exact page summary
          for (const lang of ['fa','en']) {
            const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`, { headers: { 'User-Agent': UA } }, 1);
            if (r && r.ok) {
              const d = await r.json();
              const img = d.originalimage?.source || d.thumbnail?.source;
              // Only accept images hosted on Wikimedia (Wikipedia's official image CDN).
              if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                imageUrl = img; source = `wikipedia-url-${lang}`;
                break;
              }
            }
          }
        }
      }

      // Step 2: If no URL (or URL didn't yield an image), search by show name with
      // disambiguation suffixes commonly used for TV programs. Wikipedia-only.
      if (!imageUrl && showName) {
        const q = cleanQ(showName);
        if (q) {
          for (const lang of ['fa','en']) {
            // Try common TV-program disambiguators first, then plain name as last resort.
            for (const suffix of [' (برنامه تلویزیونی)',' (مجموعه تلویزیونی)',' (TV series)',' (TV program)',' (TV show)',' (talk show)',' (film)','']) {
              const r = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q + suffix)}`, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                const img = d.originalimage?.source || d.thumbnail?.source;
                if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                  imageUrl = img; source = `wikipedia-${lang}`;
                  break;
                }
              }
            }
            if (imageUrl) break;
          }

          // Step 3: If REST summary didn't match, fall back to Wikipedia's search API.
          // This handles cases where the exact page title differs from the show name.
          if (!imageUrl) {
            for (const lang of ['fa','en']) {
              const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q + ' TV')}&format=json&srlimit=5`;
              const r = await fetchRetry(searchUrl, { headers: { 'User-Agent': UA } }, 1);
              if (r && r.ok) {
                const d = await r.json();
                if (d.query?.search) {
                  for (const item of d.query.search) {
                    const title = item.title;
                    const r2 = await fetchRetry(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { 'User-Agent': UA } }, 1);
                    if (r2 && r2.ok) {
                      const d2 = await r2.json();
                      const img = d2.originalimage?.source || d2.thumbnail?.source;
                      if (img && (img.includes('wikimedia.org') || img.includes('upload.wikimedia.org'))) {
                        imageUrl = img; source = `wikipedia-search-${lang}`;
                        break;
                      }
                    }
                  }
                }
              }
              if (imageUrl) break;
            }
          }
        }
      }

      if (!imageUrl) return json({ error: 'no Wikipedia image found for this show' }, 404, req);

      // Download the image (Wikimedia requires a User-Agent).
      const ires = await fetchRetry(imageUrl, { headers: { 'User-Agent': UA } }, 3);
      if (!ires || !ires.ok) return json({ error: 'download failed' }, 500, req);
      const buf = await ires.arrayBuffer();
      const raw = new Uint8Array(buf);
      if (raw.length < 200) return json({ error: 'image too small' }, 500, req);

      let processed;
      try {
        const sharp = (await import('sharp')).default;
        processed = await sharp(Buffer.from(raw)).resize(400, 600, { fit:'inside', withoutEnlargement:true }).jpeg({ quality:85, mozjpeg:true }).toBuffer();
      } catch(e) { processed = Buffer.from(raw); }

      db.prepare('UPDATE shows SET image_data = ?, image_mime = ?, image_source = ? WHERE num = ?').run(new Uint8Array(processed), 'image/jpeg', source, num);
      // SECURITY: only persist the wikipedia URL if it points to a valid
      // Wikipedia/Wikimedia host. Previously the raw user-supplied URL was
      // stored without hostname validation, which could allow a
      // 'javascript:' URL or arbitrary malicious host to be persisted and
      // later rendered as a clickable <a href> in the frontend (stored XSS).
      if (wikiUrl && isWikipediaUrl(wikiUrl)) {
        db.prepare('UPDATE shows SET wikipedia = ? WHERE num = ?').run(wikiUrl, num);
      } else if (wikiUrl) {
        // Invalid host — don't persist, but don't fail the whole request
        // (the image was already saved successfully).
        console.warn(`[fetch-image] rejected non-Wikipedia URL for show ${num}: ${wikiUrl.substring(0, 80)}`);
      }
      return json({ success: true, source, size: processed.length }, req);
    }

    // ----- Auth: login -----
    if (pathname === '/api/auth/login' && method === 'POST') {
      const ip = getClientIP(req, server);
      const rl = checkRateLimit(ip);
      if (!rl.ok) {
        const response = json({ error: `تلاش‌های ناموفق زیاد. لطفاً ${rl.retryAfter} ثانیه صبر کنید.` }, 429, req);
        response.headers.set('Retry-After', String(rl.retryAfter));
        return response;
      }
      let body;
      try { body = await req.json(); } catch { return json({ error: 'پاسخ نامعتبر است' }, 400, req); }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      const user = getUserByUsername(username);
      // verifyPassword is ASYNC (scrypt runs on the thread pool) — the await
      // is MANDATORY: without it passwordValid would be a truthy Promise and
      // every password would be accepted. (Integration note: PR #9's combined
      // condition was sync; adapted here to the async scrypt implementation.)
      const passwordValid = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !passwordValid || user.is_active === 0) {
        // Suspended accounts must never receive a new session; return the
        // same generic "invalid credentials" message as a bad password to
        // avoid leaking which usernames exist and which are suspended.
        recordFailedAttempt(ip);
        return json({ error: 'نام کاربری یا رمز عبور نادرست است' }, 401, req);
      }
      // Legacy-hash upgrade is handled exclusively by upgradePasswordHash()
      // below (async scrypt). Integration note: PR #9's auto-merged block
      // checked 'pbkdf2$' and called the now-async hashPassword WITHOUT
      // await — that would persist "[object Promise]" as the password hash.
      // Removed during conflict resolution.
      clearRateLimit(ip);
      // Transparent password-hash upgrade: if this account's stored hash is
      // still the legacy SHA-256 format, silently re-hash it with scrypt
      // now that we've verified the plaintext password. Every account
      // migrates itself on first login — no user action required.
      await upgradePasswordHash(user.id, password, user.password_hash);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      user.last_seen = nowSec();
      const token = createSession(user.id);
      return json({ token, user: publicUser(user, user) }, req);
    }

    // ----- Auth: logout -----
    if (pathname === '/api/auth/logout' && method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const token = String(body?.token || '');
      const auth = req.headers.get('Authorization') || '';
      const t = auth.startsWith('Bearer ') ? auth.slice(7) : token;
      if (t) destroySession(t);
      return json({ success: true }, req);
    }

    // ----- Auth: me -----
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }

    // ----- Profile -----
    if (pathname === '/api/profile' && method === 'GET') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      return json(publicUser(user, user), req);
    }
    if (pathname === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const nextUsername = String(body.username ?? user.username).trim();
      if (!nextUsername) return json({ error: 'نام کاربری نمی‌تواند خالی باشد' }, 400, req);
      const duplicateUsername = getUserByUsername(nextUsername);
      if (duplicateUsername && duplicateUsername.id !== user.id) {
        return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
      }
      try {
        db.prepare(`
          UPDATE users SET username = ?, name = ?, job_title = ?, deputy = ?, avatar = ?, phone = ?
          WHERE id = ?
        `).run(
          nextUsername,
          body.name ?? user.name,
          body.jobTitle ?? user.job_title,
          body.deputy ?? user.deputy,
          body.avatar ?? user.avatar,
          body.phone ?? user.phone,
          user.id
        );
      } catch (error) {
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'این نام کاربری قبلاً استفاده شده است' }, 409, req);
        }
        throw error;
      }
      return json(publicUser(getUserById(user.id), user), req);
    }

    // ----- Change password -----
    if (pathname === '/api/auth/change-password' && method === 'PUT') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const oldPassword = String(body?.oldPassword || '');
      const newPassword = String(body?.newPassword || '');
      if (!oldPassword || !newPassword) return json({ error: 'رمز قدیمی و جدید را وارد کنید' }, 400, req);
      if (newPassword.length < 8) return json({ error: 'رمز جدید باید حداقل ۸ کاراکتر باشد' }, 400, req);
      if (!(await verifyPassword(oldPassword, user.password_hash))) return json({ error: 'رمز فعلی نادرست است' }, 401, req);
      const newHash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      // SECURITY: rotate the session. Invalidate ALL of this user's existing
      // sessions (other devices, stolen tokens) — this is the standard
      // expectation when a password changes. Previously we only invalidated
      // the current token, which left stolen tokens valid for up to 7 days.
      // The trade-off is that other devices get logged out — which is the
      // desired security behavior on password change.
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      const newToken = createSession(user.id);
      const refreshed = getUserById(user.id);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(nowSec(), user.id);
      logActivity(user, 'change_password', 'user', user.id, 'changed own password');
      return json({ success: true, token: newToken, user: publicUser(refreshed, refreshed) }, req);
    }

    // ----- Persian full-text archive search with bounded pagination -----
    if (pathname === '/api/shows/search' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);

      const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase()
        .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
        .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
        .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
        .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
        .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      const query = normalize(url.searchParams.get('q') || url.searchParams.get('search') || '');
      const category = normalize(url.searchParams.get('category') || '');
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
      const terms = query.split(' ').filter(Boolean).slice(0, 8);
      const offset = (page - 1) * limit;
      // Normalize the DB-side category so it matches the user-side normalization:
      // - ZWNJ (U+200C) and ZWJ (U+200D) → space  (so 'تاک‌شو' matches 'تاک شو')
      // - Arabic Yeh (U+064A) → Persian Yeh (U+06CC)
      // - Arabic Kaf (U+0643) → Persian Keheh (U+06A9)
      // - Arabic Teh Marbuta (U+0629) → Persian Heh (U+0647)
      // SQLite doesn't have a unicode-normalize function, so we chain REPLACE.
      // Char codes are used to avoid encoding issues in the SQL string.
      const categoryNormSql = `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(shows.category, char(0x200C), ' '), char(0x200D), ' '), char(0x64A), char(0x6CC)), char(0x643), char(0x6A9)), char(0x629), char(0x647)))`;
      const categorySql = category ? ` AND ${categoryNormSql} LIKE ?` : '';
      const categoryParams = category ? ['%' + category + '%'] : [];
      let total = 0;
      let rows = [];

      if (terms.length && showsFtsAvailable) {
        const match = terms.map(term => '"' + term.replace(/"/g, '""') + '"*').join(' AND ');
        try {
          total = db.prepare(`SELECT COUNT(*) AS total FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid WHERE shows_fts MATCH ?${categorySql}`).get(match, ...categoryParams).total;
          rows = db.prepare(`SELECT shows.* FROM shows_fts JOIN shows ON shows.num = shows_fts.rowid
            WHERE shows_fts MATCH ?${categorySql}
            ORDER BY bm25(shows_fts, 12, 8, 6, 5, 3, 3, 3, 3, 3, 2, 2, 2),
              CASE WHEN LOWER(shows.name) = ? THEN 0 WHEN LOWER(shows.name) LIKE ? THEN 1 ELSE 2 END,
              shows.num ASC LIMIT ? OFFSET ?`).all(match, ...categoryParams, query, query + '%', limit, offset);
        } catch (error) {
          console.warn('[search] FTS query failed; using SQL fallback:', error.message);
        }
      }

      if (!terms.length || !showsFtsAvailable || (terms.length && rows.length === 0 && total === 0)) {
        const conditions = [];
        const params = [];
        for (const term of terms) {
          const pattern = '%' + term + '%';
          conditions.push('(name LIKE ? OR category LIKE ? OR summary LIKE ? OR descriptionFa LIKE ? OR source LIKE ? OR style LIKE ? OR effects LIKE ? OR layout LIKE ? OR elements LIKE ? OR materials LIKE ? OR colors LIKE ? OR lighting LIKE ?)');
          params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }
        if (category) { conditions.push(`${categoryNormSql} LIKE ?`); params.push('%' + category + '%'); }
        const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
        total = db.prepare('SELECT COUNT(*) AS total FROM shows' + where).get(...params).total;
        rows = db.prepare(`SELECT * FROM shows${where}
          ORDER BY CASE WHEN LOWER(name) = ? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END, num ASC
          LIMIT ? OFFSET ?`).all(...params, query, query + '%', limit, offset);
      }

      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        query,
      }, req);
    }

    // ----- Shows: list -----
    // NOTE: This endpoint previously returned the ENTIRE shows table
    // (1302+ rows) in one response with no pagination — a memory and
    // bandwidth risk. It is now paginated the same way as /api/shows/search.
    // The default (no params) returns page 1 limit 100 so existing callers
    // that ignore pagination still get a useful first page.
    if (pathname === '/api/shows' && method === 'GET') {
      const user = requireRole(req, ['admin', 'editor', 'viewer']);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      const page = Math.max(1, Math.min(1000000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
      const offset = (page - 1) * limit;
      const total = db.prepare('SELECT COUNT(*) AS total FROM shows').get().total;
      const rows = db.prepare('SELECT * FROM shows ORDER BY num LIMIT ? OFFSET ?').all(limit, offset);
      return json({
        shows: rows.map(rowToShow),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      }, req);
    }

    // ----- Shows: create -----
    if (pathname === '/api/shows' && method === 'POST') {
      const user = requirePermission(req, 'add_shows');
      if (!user) return permissionFailure(req, 'شما اجازه افزودن برنامه را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const videoValidation = validateShowVideos(body?.videos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      if (String(body?.operationalCapacity || '').trim() && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      const duplicate = findDuplicateShow(body);
      if (duplicate) {
        return json({ error: 'این برنامه قبلاً ثبت شده است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      const requestedNum = Number.parseInt(String(body.num || ''), 10);
      const requestedNumIsFree = Number.isSafeInteger(requestedNum) && requestedNum > 0
        && !db.prepare('SELECT 1 FROM shows WHERE num = ?').get(requestedNum);
      if (requestedNumIsFree) {
        body.num = requestedNum;
      } else {
        const max = db.prepare('SELECT MAX(num) AS m FROM shows').get();
        body.num = (max?.m || 0) + 1;
      }
      db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`).run(...showToValues(body));
      // User-created records are also protected from future seed resurrection.
      db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(body.num);
      logActivity(user, 'create_show', 'show', body.num, `Created show "${body.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(body.num)), req);
    }

    // ----- Shows: update -----
    if (pathname.startsWith('/api/shows/') && method === 'PUT') {
      const user = requirePermission(req, 'edit_shows');
      if (!user) return permissionFailure(req, 'شما اجازه ویرایش برنامه را ندارید');
      const numText = pathname.slice('/api/shows/'.length);
      const num = /^[0-9]+$/.test(numText) ? Number(numText) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) return json({ error: 'valid show number required' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      body.num = num;
      const existing = db.prepare('SELECT * FROM shows WHERE num = ?').get(num);
      // Older browser-local edits can survive a database migration even when
      // their corresponding row is absent from the shared DB. An explicit
      // PUT with a complete named record is a deliberate recovery operation,
      // not a blind overwrite: validate videos and duplicates before insert.
      const merged = existing ? { ...rowToShow(existing), ...body, num } : { ...body, num };
      const previousCapacity = existing ? String(rowToShow(existing).operationalCapacity || '') : '';
      const nextCapacity = String(merged.operationalCapacity || '');
      if (nextCapacity !== previousCapacity && user.role !== 'admin' && !isSuperAdmin(user)) {
        return json({ error: 'تکمیل ظرفیت بهره‌برداری فقط با دسترسی مدیر امکان‌پذیر است' }, 403, req);
      }
      if (!existing && (typeof merged.name !== 'string' || !merged.name.trim())) {
        return json({ error: 'show not found; a name is required to restore this record' }, 404, req);
      }
      const previousVideos = existing ? rowToShow(existing).videos : [];
      const videoValidation = validateShowVideos(merged.videos, previousVideos);
      if (!videoValidation.valid) return json({ error: videoValidation.error }, 400, req);
      // Existing records may already have a legacy duplicate in the archive.
      // Allow metadata/category edits when the record identity is unchanged;
      // only run the cross-record duplicate guard when name/IMDb/Wikipedia
      // identity is actually being changed (or when restoring a missing row).
      const previous = existing ? rowToShow(existing) : null;
      const identityChanged = !previous ||
        normalizeCatalogValue(merged.name) !== normalizeCatalogValue(previous.name) ||
        extractIMDbId(merged.imdb) !== extractIMDbId(previous.imdb) ||
        extractWikipediaTitle(merged.wikipedia) !== extractWikipediaTitle(previous.wikipedia);
      const duplicate = identityChanged ? findDuplicateShow(merged, num) : null;
      if (duplicate) {
        return json({ error: 'این برنامه با رکورد دیگری تکراری است: «' + duplicate.name + '» — ژانر اصلی: ' + getPrimaryGenre(duplicate.category), duplicate: { num: duplicate.num, name: duplicate.name, category: duplicate.category, primaryGenre: getPrimaryGenre(duplicate.category) } }, 409, req);
      }
      if (existing) {
        db.prepare(`UPDATE shows SET ${SHOW_COLUMNS.filter(column => column !== 'num').map(column => column + ' = ?').join(', ')} WHERE num = ?`)
          .run(...showToValues(merged).slice(1), num);
      } else {
        db.prepare(`INSERT INTO shows (${SHOW_COLUMNS.join(', ')}) VALUES (${SHOW_COLUMNS.map(() => '?').join(', ')})`)
          .run(...showToValues(merged));
        db.prepare('INSERT OR IGNORE INTO seeded_shows (num) VALUES (?)').run(num);
        logActivity(user, 'restore_show', 'show', num, `Restored missing show "${merged.name}" during edit`);
      }
      logActivity(user, 'update_show', 'show', num, `Updated show "${merged.name}"`);
      return json(rowToShow(db.prepare('SELECT * FROM shows WHERE num = ?').get(num)), req);
    }

    // ----- Shows: delete -----
    if (pathname.startsWith('/api/shows') && method === 'DELETE') {
      const user = requirePermission(req, 'delete_shows');
      if (!user) return permissionFailure(req, 'شما اجازه حذف برنامه را ندارید');
      const num = parseInt(url.searchParams.get('num') || '0');
      if (!num) return json({ error: 'num required' }, 400, req);
      const show = db.prepare('SELECT name FROM shows WHERE num = ?').get(num);
      db.prepare('DELETE FROM shows WHERE num = ?').run(num);
      logActivity(user, 'delete_show', 'show', num, `Deleted show "${show?.name || num}"`);
      return json({ success: true }, req);
    }

    // ----- Users: list -----
    if (pathname === '/api/users' && method === 'GET') {
      const user = requirePermission(req, 'manage_users');
      if (!user) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
      return json({ users: rows.map(u => publicUser(u, user)) }, req);
    }

    // ----- Users: create -----
    if (pathname === '/api/users' && method === 'POST') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      // Creating an admin requires the create_admins permission
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (role === 'admin' && !hasPermission(admin, 'create_admins')) {
        return json({ error: 'شما اجازه ساخت مدیر جدید ندارید' }, 403, req);
      }
      const username = String(body?.username || '').trim();
      const password = String(body?.password || '');
      const phone = String(body?.phone || '').trim();
      if (!username || !password) return json({ error: 'نام کاربری و رمز عبور را وارد کنید' }, 400, req);
      if (!phone) return json({ error: 'شماره همراه الزامی است' }, 400, req);
      if (password.length < 8) return json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد' }, 400, req);
      const existing = getUserByUsername(username);
      if (existing) return json({ error: 'نام کاربری تکراری' }, 409, req);
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = db.prepare('INSERT INTO users (username, password_hash, role, name, job_title, deputy, phone) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          username, passwordHash, role, body.name || '', body.jobTitle || '', body.deputy || '', phone
        );
      } catch (error) {
        // The UNIQUE index is the final guard against concurrent duplicate creates.
        if (String(error?.message || '').includes('UNIQUE constraint failed: users.username')) {
          return json({ error: 'نام کاربری تکراری' }, 409, req);
        }
        throw error;
      }
      logActivity(admin, 'create_user', 'user', result.lastInsertRowid, `Created user "${username}" with role "${role}"`);
      return json(publicUser(getUserById(result.lastInsertRowid), admin), req);
    }

    // ----- Users: update -----
    if (pathname.startsWith('/api/users') && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const target = getUserById(id);
      if (!target) return json({ error: 'user not found' }, 404, req);

      // Super admin protection: cannot demote or suspend super admin
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }
      // CRITICAL FIX: previously the guard was `body.isActive === false` which
      // could be bypassed by sending `isActive: 0`, `isActive: "false"`, or
      // `isActive: null`. A regular admin (who has `suspend_users` by default)
      // could then suspend the super admin, lock them out of every endpoint
      // (requireUser returns null for is_active=0), and the only recovery was
      // a manual DB edit (the startup migration does NOT reset is_active).
      // Fix: coerce to boolean first, so ANY truthy/falsy value is treated
      // consistently. The super admin can never be suspended via the API.
      if (isSuperAdmin(target) && body.isActive !== undefined && !body.isActive) {
        return json({ error: 'مدیر اصلی قابل تعلیق نیست' }, 403, req);
      }
      // Also block any attempt to change the super admin's role via the
      // `isActive: true` reactivation path (no-op, but explicit for clarity).
      if (isSuperAdmin(target) && body.role && body.role !== 'admin') {
        return json({ error: 'مدیر اصلی قابل تنزل سطح دسترسی نیست' }, 403, req);
      }

      // If upgrading a user TO admin role, check create_admins permission
      if (body.role === 'admin' && target.role !== 'admin') {
        if (!hasPermission(admin, 'create_admins')) {
          return json({ error: 'شما اجازه ارتقا به مدیر را ندارید' }, 403, req);
        }
      }

      // If suspending/activating a user, check suspend_users permission
      if (body.isActive !== undefined && body.isActive !== !!target.is_active) {
        if (!hasPermission(admin, 'suspend_users')) {
          return json({ error: 'شما اجازه تعلیق کاربران را ندارید' }, 403, req);
        }
      }

      // SECURITY: Only super admin can change permissions
      // Regular admins CANNOT modify permissions (theirs or anyone else's)
      let newPerms = target.permissions || '';
      if (Array.isArray(body.permissions)) {
        if (!isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند اختیارات را تغییر دهد' }, 403, req);
        }
        // Super admin can set any permissions (including empty = revoke all)
        newPerms = body.permissions.filter(p => ALL_PERMISSIONS[p]).join(',');
        if (newPerms === '') {
          newPerms = 'NONE'; // Special marker: explicitly no permissions
        }
        logActivity(admin, 'update_permissions', 'user', id, `Changed permissions for "${target.username}" to: ${newPerms}`);
      }

      // SECURITY: Only super admin can change another admin's role
      // Regular admins can only change role for non-admin users (e.g. viewer→editor)
      if (body.role && body.role !== target.role) {
        if (target.role === 'admin' && !isSuperAdmin(admin)) {
          return json({ error: 'تنها مدیر اصلی می‌تواند نقش مدیران را تغییر دهد' }, 403, req);
        }
      }

      // Update name, role, isActive, and permissions
      const newRole = body.role || target.role;
      const newName = body.name ?? target.name;
      const newActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : target.is_active;
      db.prepare('UPDATE users SET name = ?, role = ?, is_active = ?, permissions = ? WHERE id = ?').run(newName, newRole, newActive, newPerms, id);
      // SECURITY: if the user was just suspended, immediately destroy all
      // their sessions. Their tokens would otherwise linger in the DB for
      // up to 7 days (requireUser already blocks them at the auth gate, but
      // leaving stale rows is a forensic nuisance and inconsistent with
      // the delete path which DOES clean up sessions).
      if (newActive === 0 && target.is_active === 1) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      }
      logActivity(admin, 'update_user', 'user', id, `Updated user "${target.username}": role=${newRole}, active=${newActive}`);
      return json(publicUser(getUserById(id), admin), req);
    }

    // ----- Users: delete -----
    if (pathname.startsWith('/api/users') && method === 'DELETE') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مدیریت کاربران را ندارید');
      const id = parseInt(url.searchParams.get('id') || '0');
      // Cannot delete self
      if (id === admin.id) return json({ error: 'نمی‌توانید حساب خودتان را حذف کنید' }, 400, req);
      // Cannot delete super admin
      const target = getUserById(id);
      if (!target) return json({ error: 'کاربر یافت نشد' }, 404, req);
      if (isSuperAdmin(target)) return json({ error: 'مدیر اصلی قابل حذف نیست' }, 403, req);
      // Destroy all sessions of the deleted user
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      logActivity(admin, 'delete_user', 'user', id, `Deleted user "${target.username}"`);
      return json({ success: true }, req);
    }

    // ----- User suggestions: any signed-in user may submit; only admins may review/update. -----
    if (pathname === '/api/suggestions' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'برای ثبت پیشنهاد ابتدا وارد حساب شوید' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'متن پیام معتبر نیست' }, 400, req); }
      const message = String(body?.message || '').trim();
      const category = String(body?.category || 'پیشنهاد').trim().slice(0, 40) || 'پیشنهاد';
      if (message.length < 8) return json({ error: 'متن پیام باید حداقل ۸ نویسه باشد' }, 400, req);
      if (message.length > 5000) return json({ error: 'متن پیام نباید بیشتر از ۵۰۰۰ نویسه باشد' }, 400, req);
      const now = nowSec();
      const result = db.prepare(`INSERT INTO user_suggestions (user_id, username, message, category, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(user.id, user.username, message, category, now, now);
      logActivity(user, 'submit_suggestion', 'suggestion', result.lastInsertRowid, category);
      return json({ success: true, id: Number(result.lastInsertRowid), message: 'پیام شما برای مدیر ثبت شد' }, req);
    }
    if (pathname === '/api/suggestions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند پیام‌های کاربران را ببیند');
      const requestedLimit = parseInt(url.searchParams.get('limit') || '100', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 100;
      const rows = db.prepare('SELECT id, user_id AS userId, username, message, category, status, admin_note AS adminNote, created_at AS createdAt, updated_at AS updatedAt FROM user_suggestions ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ suggestions: rows }, req);
    }
    if (pathname === '/api/suggestions' && method === 'PUT') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'فقط مدیر یا ادمین می‌تواند وضعیت پیام را تغییر دهد');
      const id = Number(url.searchParams.get('id'));
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: 'شناسه پیام معتبر نیست' }, 400, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'اطلاعات نامعتبر است' }, 400, req); }
      const status = String(body?.status || 'new');
      const allowed = new Set(['new', 'reviewing', 'resolved', 'rejected']);
      if (!allowed.has(status)) return json({ error: 'وضعیت انتخاب‌شده معتبر نیست' }, 400, req);
      const adminNote = String(body?.adminNote || '').trim().slice(0, 2000);
      const result = db.prepare('UPDATE user_suggestions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?').run(status, adminNote, nowSec(), id);
      if (!result.changes) return json({ error: 'پیام پیدا نشد' }, 404, req);
      logActivity(admin, 'review_suggestion', 'suggestion', id, status);
      return json({ success: true }, req);
    }

    // ----- Activity log -----
    if (pathname === '/api/activity' && method === 'GET') {
      const admin = requirePermission(req, 'view_activity');
      // 401 (no/invalid token) vs 403 (insufficient privilege) — PR #9.
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده گزارش فعالیت را ندارید');
      // Clamp limit to [1, 200] — previously negative values bypassed the
      // upper bound and returned the entire log (DoS via large result set).
      const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
      const logs = db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
      return json({ logs }, req);
    }

    // ----- Permissions list -----
    if (pathname === '/api/permissions' && method === 'GET') {
      const admin = requirePermission(req, 'manage_users');
      if (!admin) return permissionFailure(req, 'شما اجازه مشاهده اختیارات را ندارید');
      return json({ permissions: Object.keys(ALL_PERMISSIONS) }, req);
    }

    // ----- Analytics: track a user action (view_show, export_pdf, publish_show) -----
    // Any authenticated user can track their own actions for analytics.
    if (pathname === '/api/analytics/track' && method === 'POST') {
      const user = requireUser(req);
      if (!user) return json({ error: 'Unauthorized' }, 401, req);
      let body;
      try { body = await req.json(); } catch { return json({ error: 'invalid body' }, 400, req); }
      const action = String(body?.action || '').trim();
      const targetType = String(body?.targetType || 'show').trim();
      const targetId = String(body?.targetId || '').trim();
      const details = String(body?.details || '').trim();
      const validActions = ['view_show', 'export_pdf', 'export_excel', 'publish_show', 'open_show_details'];
      if (!validActions.includes(action)) {
        return json({ error: 'invalid action' }, 400, req);
      }
      logActivity(user, action, targetType, targetId, details);
      return json({ success: true }, req);
    }

    // ----- Analytics: comprehensive report for the Reports tab in Settings -----
    if (pathname === '/api/analytics/report' && method === 'GET') {
      const user = requirePermission(req, 'export_reports');
      if (!user) return permissionFailure(req, 'شما اجازه دریافت گزارش‌ها را ندارید');

      // Time window: default 30 days
      const days = Math.min(parseInt(url.searchParams.get('days') || '30'), 365);
      const since = nowSec() - days * 86400;

      // 1. Daily active users (last N days) — count DISTINCT users per day from activity_log
      const dailyActive = db.prepare(`
        SELECT date(created_at, 'unixepoch') AS day, COUNT(DISTINCT user_id) AS users
        FROM activity_log
        WHERE created_at >= ? AND user_id > 0
        GROUP BY day ORDER BY day ASC
      `).all(since);

      // 2. Total views, exports, publishes in the window
      const totals = db.prepare(`
        SELECT
          SUM(CASE WHEN action = 'view_show' THEN 1 ELSE 0 END) AS views,
          SUM(CASE WHEN action = 'export_pdf' THEN 1 ELSE 0 END) AS pdfExports,
          SUM(CASE WHEN action = 'export_excel' THEN 1 ELSE 0 END) AS excelExports,
          SUM(CASE WHEN action = 'publish_show' THEN 1 ELSE 0 END) AS publishes
        FROM activity_log WHERE created_at >= ?
      `).get(since);

      // 3. Most-viewed shows (top 10) in the window
      const topShows = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS views
        FROM activity_log
        WHERE action = 'view_show' AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY views DESC LIMIT 10
      `).all(since);

      // 4. Most-exported shows (PDF) in the window
      const topExports = db.prepare(`
        SELECT target_id AS num, COUNT(*) AS exports
        FROM activity_log
        WHERE action IN ('export_pdf', 'export_excel') AND created_at >= ? AND target_id != ''
        GROUP BY target_id ORDER BY exports DESC LIMIT 10
      `).all(since);

      // 5. Incomplete programs — shows missing critical fields
      // Critical fields: name, summary, descriptionFa, materials, style, colors
      const allShows = db.prepare(`
        SELECT num, name, summary, descriptionFa, materials, style, colors, layout, elements, lighting
        FROM shows
      `).all();
      const incomplete = [];
      for (const s of allShows) {
        const missing = [];
        if (!s.name || s.name.trim() === '') missing.push('name');
        if (!s.summary || s.summary.trim() === '') missing.push('summary');
        if (!s.descriptionFa || s.descriptionFa.trim() === '') missing.push('descriptionFa');
        if (!s.materials || s.materials.trim() === '') missing.push('materials');
        if (!s.style || s.style.trim() === '') missing.push('style');
        if (!s.colors || s.colors.trim() === '') missing.push('colors');
        if (!s.layout || s.layout.trim() === '') missing.push('layout');
        if (missing.length > 0) incomplete.push({ num: s.num, name: s.name, missing });
      }

      // 6. Online users right now (active in last 2 minutes from sessions + last_seen)
      const onlineUsers = db.prepare(`
        SELECT id, username, name, role, last_seen
        FROM users
        WHERE is_active = 1 AND last_seen > ?
        ORDER BY last_seen DESC
      `).all(nowSec() - 120);

      return json({
        windowDays: days,
        dailyActive,
        totals: {
          views: totals?.views || 0,
          pdfExports: totals?.pdfExports || 0,
          excelExports: totals?.excelExports || 0,
          publishes: totals?.publishes || 0,
        },
        topShows,
        topExports,
        incompletePrograms: incomplete,
        incompleteCount: incomplete.length,
        totalShows: allShows.length,
        onlineUsers: onlineUsers.map(u => ({
          id: u.id, username: u.username, name: u.name, role: u.role,
          lastSeenSecondsAgo: nowSec() - (u.last_seen || 0),
        })),
        onlineCount: onlineUsers.length,
      }, req);
    }

    return json({ error: 'Not Found', path: pathname }, 404, req);
  },
});

console.log(`[bankresaneh-api] listening on http://localhost:${PORT}`);
