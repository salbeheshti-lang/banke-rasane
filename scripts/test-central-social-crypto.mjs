import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const { encryptSocialToken, decryptSocialToken, socialTokenFingerprint } =
  await import('../src/lib/central-social-crypto.ts');

const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const token = '123456789:unit-test-secret-token-value';
const encrypted = await encryptSocialToken(token, key);
assert.ok(encrypted.ciphertext.length > 0);
assert.ok(encrypted.iv.length > 0);
assert.ok(encrypted.authTag.length > 0);
assert.notEqual(encrypted.ciphertext, token);
assert.equal(await decryptSocialToken(encrypted.ciphertext, encrypted.iv, encrypted.authTag, key), token);
assert.equal(await socialTokenFingerprint(token), await socialTokenFingerprint(token));
const wrongKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['decrypt']);
await assert.rejects(() => decryptSocialToken(encrypted.ciphertext, encrypted.iv, encrypted.authTag, wrongKey));
console.log('Central social bot AES-GCM encryption, authentication-tag storage, decryption and fingerprint checks passed.');
