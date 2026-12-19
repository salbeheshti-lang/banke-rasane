import assert from 'node:assert/strict';
import { createHmac, randomBytes, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { scryptAsync } from '@noble/hashes/scrypt.js';

const scrypt = promisify(nodeScrypt);
const password = 'BankResaneh-Compatibility-Test-2026';
const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const options = { N: 2 ** 17, r: 8, p: 1, dkLen: 32, maxmem: 256 * 1024 * 1024 };
const [clientKey, serverKey] = await Promise.all([
  scryptAsync(new TextEncoder().encode(password), new Uint8Array(salt), options),
  scrypt(password, salt, 32, { N: options.N, r: options.r, p: options.p, maxmem: options.maxmem }),
]);
assert.deepEqual(Buffer.from(clientKey), serverKey, 'browser scrypt output must match the existing Node scrypt verifier');

const pepper = randomBytes(32);
const storedMac = createHmac('sha256', pepper).update(serverKey).digest();
const loginMac = createHmac('sha256', pepper).update(Buffer.from(clientKey)).digest();
assert.equal(timingSafeEqual(storedMac, loginMac), true, 'Worker pepper verifier must accept the correct derived key');

const wrongKey = await scryptAsync(new TextEncoder().encode(password + '!'), new Uint8Array(salt), options);
const wrongMac = createHmac('sha256', pepper).update(Buffer.from(wrongKey)).digest();
assert.equal(timingSafeEqual(storedMac, wrongMac), false, 'wrong password must not match the peppered verifier');

console.log('Central auth KDF compatibility and pepper verification passed.');
