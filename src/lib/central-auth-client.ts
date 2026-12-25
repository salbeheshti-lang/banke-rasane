import { getCentralApiUrl } from '@/lib/central-api-url';
import { scryptAsync } from '@noble/hashes/scrypt.js';

type PasswordKdfDescriptor = {
  scheme: 'scrypt' | 'sha256-salted' | 'sha256-legacy';
  salt?: string;
  n?: number;
  r?: number;
  p?: number;
};

type LoginChallenge = PasswordKdfDescriptor & { challengeId: string; expiresIn: number };

const encoder = new TextEncoder();
const toHex = (bytes: Uint8Array) => [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
function fromHex(value: string): Uint8Array {
  if (!/^(?:[a-f0-9]{2})+$/i.test(value)) throw new Error('پاسخ امنیتی سرور نامعتبر است');
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function deriveVerifier(password: string, challenge: PasswordKdfDescriptor): Promise<Uint8Array> {
  if (challenge.scheme === 'scrypt') {
    if (!challenge.salt || !/^[a-f0-9]{32}$/i.test(challenge.salt) || !Number.isInteger(challenge.n) || challenge.n! < 32768 || challenge.n! > 262144 || (challenge.n! & (challenge.n! - 1)) !== 0 || challenge.r !== 8 || challenge.p !== 1) {
      throw new Error('پارامترهای رمزنگاری سرور نامعتبر است');
    }
    return scryptAsync(encoder.encode(password), fromHex(challenge.salt), {
      N: challenge.n!, r: challenge.r!, p: challenge.p!, dkLen: 32,
      maxmem: 256 * 1024 * 1024,
    });
  }
  if (challenge.scheme === 'sha256-salted') {
    if (!challenge.salt) throw new Error('نمک رمزنگاری سرور نامعتبر است');
  } else if (challenge.scheme !== 'sha256-legacy') {
    throw new Error('روش رمزنگاری ورود پشتیبانی نمی‌شود');
  }
  const input = challenge.scheme === 'sha256-salted' ? challenge.salt + password : password;
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return new Uint8Array(digest);
}

export async function deriveCentralPasswordCredential(password: string): Promise<{ passwordSalt: string; passwordKey: string; n: number; r: number; p: number }> {
  if (password.length < 8) throw new Error('رمز عبور باید حداقل ۸ کاراکتر باشد');
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const n = 131072, r = 8, p = 1;
  const key = await scryptAsync(encoder.encode(password), salt, {
    N: n, r, p, dkLen: 32, maxmem: 256 * 1024 * 1024,
  });
  return { passwordSalt: toHex(salt), passwordKey: toHex(key), n, r, p };
}

export async function centralChangePassword(oldPassword: string, newPassword: string): Promise<any> {
  const token = localStorage.getItem('bankresaneh_token');
  if (!token) throw new Error('ابتدا وارد حساب کاربری شوید');
  const challengeResponse = await fetch(getCentralApiUrl('auth/password-challenge'), {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + token },
    cache: 'no-store',
  });
  const challenge = await challengeResponse.json().catch(() => ({}));
  if (!challengeResponse.ok) throw new Error(challenge.error || 'دریافت اطلاعات رمز فعلی ناموفق بود');
  const oldPasswordKey = toHex(await deriveVerifier(oldPassword, challenge as PasswordKdfDescriptor));
  const next = await deriveCentralPasswordCredential(newPassword);
  const response = await fetch(getCentralApiUrl('auth/change-password'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    cache: 'no-store',
    body: JSON.stringify({ oldPasswordKey, ...next }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.token || !data.user) throw new Error(data.error || 'تغییر رمز عبور ناموفق بود');
  localStorage.setItem('bankresaneh_token', data.token);
  localStorage.setItem('bankresaneh_user', JSON.stringify(data.user));
  return data;
}

export async function centralLogin(username: string, password: string): Promise<{ token: string; user: any }> {
  const cleanUsername = username.trim();
  const challengeResponse = await fetch(getCentralApiUrl('auth/challenge'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ username: cleanUsername }),
  });
  const challengeData = await challengeResponse.json().catch(() => ({}));
  if (!challengeResponse.ok) {
    const error = new Error(challengeData.error || 'دریافت چالش ورود ناموفق بود') as Error & { retryAfter?: number };
    if (Number.isFinite(challengeData.retryAfter)) error.retryAfter = Number(challengeData.retryAfter);
    throw error;
  }
  const challenge = challengeData as LoginChallenge;
  if (!challenge.challengeId) throw new Error('چالش ورود ناقص است');

  const verifier = await deriveVerifier(password, challenge);
  const derivedKey = toHex(verifier);

  const response = await fetch(getCentralApiUrl('auth/login'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ username: cleanUsername, challengeId: challenge.challengeId, derivedKey }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.token || !data.user) {
    const error = new Error(data.error || 'نام کاربری یا رمز عبور اشتباه است') as Error & { retryAfter?: number };
    if (Number.isFinite(data.retryAfter)) error.retryAfter = Number(data.retryAfter);
    throw error;
  }
  localStorage.setItem('bankresaneh_token', data.token);
  localStorage.setItem('bankresaneh_user', JSON.stringify(data.user));
  return { token: data.token, user: data.user };
}
