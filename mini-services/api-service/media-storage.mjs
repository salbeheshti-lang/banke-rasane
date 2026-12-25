import { createBackblazeB2Storage } from './backblaze-b2-storage.mjs';

const B2_REQUIRED_ENV = Object.freeze([
  'B2_ENDPOINT',
  'B2_BUCKET',
  'B2_REGION',
  'B2_KEY_ID',
  'B2_APPLICATION_KEY',
]);

// Media storage is cloud-only. The desktop/API service must never fall back to
// a directory on the user's computer or create a machine-specific media tree.
export function resolveMediaStorageProvider(env = process.env) {
  const missing = B2_REQUIRED_ENV.filter(key => !String(env[key] || '').trim());
  if (missing.length) {
    throw new Error('Backblaze B2 is required for media storage. Missing: ' + missing.join(', ') + '. Local filesystem storage is disabled.');
  }
  return 'b2';
}

export const mediaStorage = createBackblazeB2Storage();
