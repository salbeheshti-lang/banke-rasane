import { getCloudflareContext } from '@opennextjs/cloudflare';

type SocialEnv = { BANKRESANEH_SOCIAL_ENCRYPTION_KEY?: string };

function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  return Uint8Array.from(value).buffer as ArrayBuffer;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
function encodeBase64(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value));
}
function decodeKey(value: string): Uint8Array | null {
  const raw = value.trim();
  try {
    if (/^[a-f0-9]{64}$/i.test(raw)) return Uint8Array.from(raw.match(/.{2}/g) || [], byte => parseInt(byte, 16));
    const decoded = decodeBase64(raw);
    return decoded.length === 32 ? decoded : null;
  } catch { return null; }
}
export async function getSocialEncryptionKey(): Promise<CryptoKey | null> {
  let configured = '';
  try { configured = String((getCloudflareContext().env as SocialEnv).BANKRESANEH_SOCIAL_ENCRYPTION_KEY || '').trim(); }
  catch { configured = ''; }
  const bytes = decodeKey(configured);
  if (!bytes) return null;
  return crypto.subtle.importKey('raw', asArrayBuffer(bytes), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
export async function encryptSocialToken(token: string, key: CryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const combined = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: asArrayBuffer(iv) }, key, asArrayBuffer(new TextEncoder().encode(token))));
  const split = combined.length - 16;
  return { ciphertext: encodeBase64(combined.slice(0, split)), authTag: encodeBase64(combined.slice(split)), iv: encodeBase64(iv) };
}
export async function decryptSocialToken(ciphertext: string, iv: string, authTag: string, key: CryptoKey): Promise<string> {
  const encrypted = new Uint8Array([...decodeBase64(ciphertext), ...decodeBase64(authTag)]);
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: asArrayBuffer(decodeBase64(iv)) }, key, asArrayBuffer(encrypted));
  return new TextDecoder().decode(clear);
}
export async function socialTokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', asArrayBuffer(new TextEncoder().encode(token)));
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}
