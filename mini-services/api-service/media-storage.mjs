import { randomUUID, createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { createBackblazeB2Storage } from './backblaze-b2-storage.mjs';

export const MEDIA_STORAGE_LIMIT_BYTES = 100 * 1024 * 1024 * 1024;
export const MEDIA_STORAGE_CATEGORIES = Object.freeze(['images', 'videos', 'social-videos', 'pdf', 'documents', 'backups', 'temp']);

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/gif', 'gif'], ['image/avif', 'avif'],
  ['video/mp4', 'mp4'], ['video/webm', 'webm'], ['application/pdf', 'pdf'],
  ['application/msword', 'doc'], ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.ms-excel', 'xls'], ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/vnd.ms-powerpoint', 'ppt'], ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['text/plain', 'txt'], ['text/csv', 'csv'], ['application/zip', 'zip'],
  ['application/x-sqlite3', 'sqlite'], ['application/vnd.sqlite3', 'sqlite'], ['application/octet-stream', 'bin'],
]);

const CATEGORY_MAX_BYTES = Object.freeze({
  images: 50 * 1024 * 1024,
  videos: 200 * 1024 * 1024,
  'social-videos': 12 * 1024 * 1024,
  pdf: 100 * 1024 * 1024,
  documents: 200 * 1024 * 1024,
  backups: 10 * 1024 * 1024 * 1024,
  temp: 200 * 1024 * 1024,
});

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function defaultStorageRoot() {
  if (process.env.BANKRESANEH_STORAGE_ROOT) return path.resolve(process.env.BANKRESANEH_STORAGE_ROOT);
  if (process.platform === 'win32') return 'D:\\BankResaneh-Storage';
  return path.resolve(process.env.BANKRESANEH_DATA_DIR || process.cwd(), 'BankResaneh-Storage');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function createMediaStorage(options = {}) {
  const root = path.resolve(options.root || defaultStorageRoot());
  const limitBytes = Number.isSafeInteger(options.limitBytes) && options.limitBytes > 0
    ? options.limitBytes
    : MEDIA_STORAGE_LIMIT_BYTES;
  const lockPath = path.join(root, '.quota.lock');
  let canonicalRoot = null;

  async function ensureDirectory(directory) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Storage directory is not a real directory');
    const real = await fs.realpath(directory);
    if (canonicalRoot && !isInside(canonicalRoot, real)) throw new Error('Storage path escapes the configured root');
    return real;
  }

  async function init() {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const rootStat = await fs.lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Storage root must be a real directory, not a symlink');
    canonicalRoot = await fs.realpath(root);
    for (const category of MEDIA_STORAGE_CATEGORIES) {
      await ensureDirectory(path.join(canonicalRoot, category));
    }
    // A readable directory is not necessarily writable (for example after
    // changing Windows ACLs); probe an atomic create/delete before reporting ready.
    const writeProbe = path.join(canonicalRoot, '.write-probe-' + randomUUID());
    await fs.writeFile(writeProbe, new Uint8Array([1]), { flag: 'wx', mode: 0o600 });
    await fs.unlink(writeProbe);
    return { root: canonicalRoot, limitBytes };
  }

  async function scanUsage() {
    if (!canonicalRoot) await init();
    const byCategory = Object.fromEntries(MEDIA_STORAGE_CATEGORIES.map(category => [category, 0]));
    let usedBytes = 0;
    async function walk(directory, category) {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (directory === canonicalRoot && entry.name === '.quota.lock') continue;
        const full = path.join(directory, entry.name);
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink()) throw new Error('Symbolic links are not allowed inside media storage');
        if (stat.isDirectory()) {
          await walk(full, category);
        } else if (stat.isFile()) {
          usedBytes += stat.size;
          if (category) byCategory[category] += stat.size;
        }
      }
    }
    for (const category of MEDIA_STORAGE_CATEGORIES) {
      await walk(path.join(canonicalRoot, category), category);
    }
    // Count root-level regular files too; only the transient lock file is excluded.
    for (const entry of await fs.readdir(canonicalRoot, { withFileTypes: true })) {
      if (MEDIA_STORAGE_CATEGORIES.includes(entry.name) || entry.name === '.quota.lock') continue;
      const full = path.join(canonicalRoot, entry.name);
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) throw new Error('Symbolic links are not allowed inside media storage');
      if (stat.isFile()) usedBytes += stat.size;
      else if (stat.isDirectory()) await walk(full, null);
    }
    return { usedBytes, limitBytes, availableBytes: Math.max(0, limitBytes - usedBytes), byCategory };
  }

  async function withQuotaLock(work) {
    if (!canonicalRoot) await init();
    const deadline = Date.now() + 10_000;
    let handle;
    while (!handle) {
      try {
        handle = await fs.open(lockPath, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > 30_000) await fs.unlink(lockPath);
        } catch {}
        if (Date.now() >= deadline) throw new Error('Storage quota is busy; please retry');
        await sleep(50);
      }
    }
    try {
      return await work();
    } finally {
      await handle.close().catch(() => {});
      await fs.unlink(lockPath).catch(() => {});
    }
  }

  async function findFile(id) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id || ''))) return null;
    if (!canonicalRoot) await init();
    for (const category of MEDIA_STORAGE_CATEGORIES) {
      const directory = path.join(canonicalRoot, category);
      const names = await fs.readdir(directory);
      const name = names.find(item => item.startsWith(id + '.'));
      if (!name) continue;
      const full = path.resolve(directory, name);
      if (!isInside(canonicalRoot, full)) throw new Error('Invalid media path');
      const stat = await fs.lstat(full);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Stored media is not a regular file');
      return { id, category, name, path: full, size: stat.size, mime: [...MIME_EXTENSIONS].find(([, ext]) => ext === path.extname(name).slice(1))?.[0] || 'application/octet-stream' };
    }
    return null;
  }

  async function store(category, input, mimeType, options = {}) {
    if (!MEDIA_STORAGE_CATEGORIES.includes(category) || category === 'temp') {
      return { ok: false, status: 400, error: 'Invalid media category' };
    }
    const mime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const extension = MIME_EXTENSIONS.get(mime);
    if (!extension) return { ok: false, status: 415, error: 'Unsupported media type' };
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
    if (!buffer.length) return { ok: false, status: 400, error: 'Empty media file' };
    if (buffer.length > CATEGORY_MAX_BYTES[category]) return { ok: false, status: 413, error: 'File exceeds the per-category size limit' };
    if (!canonicalRoot) await init();

    return withQuotaLock(async () => {
      const usage = await scanUsage();
      if (usage.usedBytes + buffer.length > limitBytes) {
        return { ok: false, status: 413, error: 'The 100 GiB media storage quota has been reached', usage };
      }
      // Respect the actual volume capacity as well as the application quota.
      try {
        const disk = await fs.statfs(canonicalRoot);
        const freeBytes = Number(disk.bavail) * Number(disk.bsize);
        if (Number.isFinite(freeBytes) && freeBytes < buffer.length + 64 * 1024 * 1024) {
          return { ok: false, status: 507, error: 'فضای آزاد دیسک برای ذخیره امن فایل کافی نیست', usage };
        }
      } catch {
        // Some supported filesystems do not expose statfs; the hard app quota remains enforced.
      }
      const requestedId = String(options?.id || '');
      if (requestedId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedId)) return { ok: false, status: 400, error: 'Invalid media id' };
      const id = requestedId || randomUUID();
      const tempPath = path.join(canonicalRoot, 'temp', id + '.tmp');
      const targetPath = path.join(canonicalRoot, category, id + '.' + extension);
      if (!isInside(canonicalRoot, tempPath) || !isInside(canonicalRoot, targetPath)) {
        return { ok: false, status: 400, error: 'Invalid storage path' };
      }
      try {
        const handle = await fs.open(tempPath, 'wx', 0o600);
        try {
          await handle.writeFile(buffer);
          await handle.sync();
        } finally {
          await handle.close();
        }
        // A hard-link creation is atomic and fails with EEXIST; unlike rename,
        // it never replaces an existing UUID object on POSIX or Windows.
        await fs.link(tempPath, targetPath);
        await fs.unlink(tempPath);
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        const nextUsage = await scanUsage();
        return {
          ok: true, id, category, mime, size: buffer.length, sha256,
          url: '/api/media/' + id,
          fileName: id + '.' + extension,
          usedBytes: nextUsage.usedBytes, limitBytes, availableBytes: nextUsage.availableBytes,
        };
      } catch (error) {
        await fs.unlink(tempPath).catch(() => {});
        if (error?.code === 'EEXIST') {
          return { ok: false, status: 409, error: 'Media object already exists; overwrite is disabled' };
        }
        throw error;
      }
    });
  }

  async function get(id) {
    const found = await findFile(id);
    if (!found) return null;
    const bytes = await fs.readFile(found.path);
    return { id: found.id, category: found.category, mime: found.mime, size: bytes.length, fileName: found.name, bytes };
  }

  async function getInfo(id) {
    const found = await findFile(id);
    if (!found) return null;
    return { id: found.id, category: found.category, mime: found.mime, size: found.size, fileName: found.name };
  }

  async function readRange(id, start, end) {
    const found = await findFile(id);
    if (!found) return null;
    const safeStart = Math.max(0, Math.min(found.size - 1, Number(start)));
    const safeEnd = Math.max(safeStart, Math.min(found.size - 1, Number(end)));
    const length = safeEnd - safeStart + 1;
    const handle = await fs.open(found.path, 'r');
    try {
      const bytes = Buffer.alloc(length);
      const result = await handle.read(bytes, 0, length, safeStart);
      return {
        id: found.id, category: found.category, mime: found.mime, size: found.size, fileName: found.name,
        start: safeStart, end: safeStart + result.bytesRead - 1,
        bytes: result.bytesRead === length ? bytes : bytes.subarray(0, result.bytesRead),
      };
    } finally {
      await handle.close();
    }
  }

  async function manifest() {
    if (!canonicalRoot) await init();
    const entries = [];
    for (const category of MEDIA_STORAGE_CATEGORIES) {
      const directory = path.join(canonicalRoot, category);
      for (const name of await fs.readdir(directory)) {
        const full = path.resolve(directory, name);
        if (!isInside(canonicalRoot, full)) throw new Error('Invalid media manifest path');
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Non-regular file in media storage');
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(full)) hash.update(chunk);
        const extension = path.extname(name).slice(1).toLowerCase();
        entries.push({
          id: path.basename(name, path.extname(name)),
          fileName: name,
          category,
          mime: [...MIME_EXTENSIONS].find(([, ext]) => ext === extension)?.[0] || 'application/octet-stream',
          size: stat.size,
          sha256: hash.digest('hex'),
          modifiedAt: Math.floor(stat.mtimeMs),
        });
      }
    }
    return entries.sort((a, b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
  }

  async function remove(id) {
    return withQuotaLock(async () => {
      const found = await findFile(id);
      if (!found) return false;
      await fs.unlink(found.path);
      return true;
    });
  }

  return { root, limitBytes, init, stats: scanUsage, store, get, getInfo, readRange, manifest, remove };
}

const B2_REQUIRED_ENV = Object.freeze([
  'B2_ENDPOINT',
  'B2_BUCKET',
  'B2_REGION',
  'B2_KEY_ID',
  'B2_APPLICATION_KEY',
]);

// Local filesystem storage is permitted only for explicit non-production use.
// Production must fail closed instead of silently writing user data to an
// ephemeral container filesystem when durable Backblaze B2 is unavailable.
export function resolveMediaStorageProvider(env = process.env) {
  const configured = B2_REQUIRED_ENV.filter(key => String(env[key] || '').trim());
  if (configured.length === 0) {
    if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production') {
      throw new Error('Production media storage requires Backblaze B2. Local filesystem storage is disabled.');
    }
    return 'local';
  }
  const missing = B2_REQUIRED_ENV.filter(key => !String(env[key] || '').trim());
  if (missing.length) {
    throw new Error('Incomplete Backblaze B2 configuration. Missing: ' + missing.join(', '));
  }
  return 'b2';
}

export const mediaStorage = resolveMediaStorageProvider() === 'b2'
  ? createBackblazeB2Storage()
  : createMediaStorage();

