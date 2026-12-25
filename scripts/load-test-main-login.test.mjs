import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CHALLENGE_PATH, DEFAULT_STAGES, LOGIN_PATH, MAIN_WORKER_ORIGIN, ME_PATH,
  deriveVerifier, parseAccounts, parseStages, shouldStop, summarize, validateMainTarget,
} from './load-test-main-login.mjs';

test('default stages stay within the login challenge per-IP ceiling', () => {
  assert.deepEqual(DEFAULT_STAGES, [1, 2, 4, 8]);
  assert.equal(Math.max(...DEFAULT_STAGES), 8);
  assert.equal(CHALLENGE_PATH, '/api/central/v1/auth/challenge');
  assert.equal(LOGIN_PATH, '/api/central/v1/auth/login');
  assert.equal(ME_PATH, '/api/central/v1/auth/me');
});

test('stages are increasing and bounded to eight concurrent users', () => {
  assert.deepEqual(parseStages('1,2,4,8'), [1, 2, 4, 8]);
  assert.throws(() => parseStages('1,4,2'), /strictly increasing/);
  assert.throws(() => parseStages('9'), /between 1 and 8/);
});

test('only unique dedicated loadtest accounts are accepted', () => {
  const accounts = parseAccounts(JSON.stringify([
    { username: 'loadtest-01', password: 'long-test-password' },
    { username: 'loadtest-02', password: 'another-test-password' },
  ]));
  assert.equal(accounts.length, 2);
  assert.throws(() => parseAccounts(JSON.stringify([{ username: 'admin', password: 'not-for-test' }])), /loadtest-/);
  assert.throws(() => parseAccounts(JSON.stringify([
    { username: 'loadtest-01', password: 'password-123' },
    { username: 'LOADTEST-01', password: 'password-456' },
  ])), /unique/);
  assert.throws(() => parseAccounts(JSON.stringify([{ username: 'loadtest-01', password: 'short' }])), /at least 8/);
});

test('password proof derivation matches all supported server schemes', async () => {
  assert.equal((await deriveVerifier('password', { scheme: 'sha256-legacy' })).length, 64);
  assert.equal((await deriveVerifier('password', { scheme: 'sha256-salted', salt: '001122' })).length, 64);
  assert.equal((await deriveVerifier('password', {
    scheme: 'scrypt', salt: '00112233445566778899aabbccddeeff', n: 32768, r: 8, p: 1,
  })).length, 64);
  await assert.rejects(() => deriveVerifier('password', { scheme: 'scrypt', salt: 'bad', n: 32768, r: 8, p: 1 }), /invalid scrypt/);
});

test('Main target is pinned and QA is rejected', () => {
  assert.equal(validateMainTarget(MAIN_WORKER_ORIGIN, MAIN_WORKER_ORIGIN), MAIN_WORKER_ORIGIN);
  assert.throws(() => validateMainTarget('https://bankresaneh-visual-preview-qa.ginx11x5frrby9mvb.workers.dev', MAIN_WORKER_ORIGIN), /QA hosts/);
  assert.throws(() => validateMainTarget('https://example.com', MAIN_WORKER_ORIGIN), /verified BankResaneh Main Worker origin/);
});

test('summary and stop policy report auth/rate-limit and server failures', () => {
  const summary = summarize([
    { success: true, challengeStatus: 200, loginStatus: 200, meStatus: 200, totalMs: 100 },
    { success: false, challengeStatus: 200, loginStatus: 429, meStatus: null, totalMs: 150 },
  ]);
  assert.equal(summary.loginFlows, 2);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.statuses.loginStatus['429'], 1);
  assert.match(shouldStop(summary) || '', /rate-limit/);
  const failed = summarize([{ success: false, challengeStatus: 200, loginStatus: 503, meStatus: null, totalMs: 10000 }]);
  assert.match(shouldStop(failed) || '', /5xx/);
});

test('dry-run is offline and prints the Main login flow without credentials', () => {
  const script = fileURLToPath(new URL('./load-test-main-login.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--dry-run', '--stages', '1,2,4,8'], {
    encoding: 'utf8',
    env: { ...process.env, BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS: '', BANKRESANEH_LOGIN_LOAD_TEST_CONFIRM_MAIN: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.mode, 'DRY-RUN');
  assert.equal(plan.target, MAIN_WORKER_ORIGIN);
  assert.deepEqual(plan.flow, ['POST challenge', 'derive password proof', 'POST login', 'GET /me']);
  assert.equal(plan.requiredDedicatedViewerAccounts, 8);
  assert.equal(plan.maximumLoginFlows, 15);
});

test('execution is blocked without explicit Main confirmation', () => {
  const script = fileURLToPath(new URL('./load-test-main-login.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--execute'], {
    encoding: 'utf8',
    env: { ...process.env, BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS: JSON.stringify([{ username: 'loadtest-01', password: 'test-password-123' }]), BANKRESANEH_LOGIN_LOAD_TEST_CONFIRM_MAIN: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--confirm-main/);
});
