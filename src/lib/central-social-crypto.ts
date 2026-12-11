import { getCloudflareContext } from '@opennextjs/cloudflare';

type SocialEnv = { BANKRESANEH_SOCIAL_ENCRYPTION_KEY?: string };

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function decodeKey(value: string): Uint8Array | null {
  const raw = value.trim();
  try {
    if (/^[a-f0-9]{64}$/i.test(raw)) {
      return Uint8Array.from(raw.match(/.{2}/g) || [], byte => parseInt(byte, 16));
    }
    const decoded = decodeBase64(raw);
    return decoded.length === 32 ? decoded : null;
  } catch {
    return null;
  }
}

export async function getSocialEncryptionKey(): Promise<CryptoKey | null> {
  let configured = '';
  try {
    const env = getCloudflareContext().env as SocialEnv;
    configured = String(env.BANKRESANEH_SOCIAL_ENCRYPTION_KEY || '').trim();
  } catch {
    configured = '';
  }
  const bytes = decodeKey(configured);
  if (!bytes) return null;
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptSocialToken(token: string, key: CryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token));
  return {
    ciphertext: btoa(String.fromCharCode(...new Uint8Array(ciphertext))),
    iv: btoa(String.fromCharCode(...iv)),
  };
}

export async function decryptSocialToken(ciphertext: string, iv: string, key: CryptoKey): Promise<string> {
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64(iv) }, key, decodeBase64(ciphertext));
  return new TextDecoder().decode(clear);
}

export async function socialTokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}
