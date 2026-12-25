#!/usr/bin/env node
/**
 * Guarded Main login-flow load test.
 * Uses challenge -> password proof -> login -> authenticated /me.
 * Only dedicated loadtest-* viewer accounts are accepted.
 */
import { createHash, scrypt as nodeScrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const scrypt = promisify(nodeScrypt);
export const MAIN_WORKER_ORIGIN = 'https://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev';
export const CONFIRMATION_VALUE = 'I_ACCEPT_MAIN_LOGIN_LOAD_TEST';
export const DEFAULT_STAGES = Object.freeze([1, 2, 4, 8]);
export const MAX_CONCURRENT_USERS = 8;
export const MAX_TOTAL_LOGIN_FLOWS = 36;
export const CHALLENGE_PATH = '/api/central/v1/auth/challenge';
export const LOGIN_PATH = '/api/central/v1/auth/login';
export const ME_PATH = '/api/central/v1/auth/me';

export function parseStages(value) {
  const stages = String(value || DEFAULT_STAGES.join(',')).split(',').map((part) => Number.parseInt(part.trim(), 10));
  if (!stages.length || stages.some((n) => !Number.isInteger(n) || n < 1 || n > MAX_CONCURRENT_USERS)) {
    throw new Error('Stages must be comma-separated integers between 1 and ' + MAX_CONCURRENT_USERS + '.');
  }
  if (stages.some((n, i) => i > 0 && n <= stages[i - 1])) throw new Error('Stages must be strictly increasing.');
  if (stages.reduce((sum, n) => sum + n, 0) > MAX_TOTAL_LOGIN_FLOWS) throw new Error('The plan exceeds the hard limit of 36 login flows.');
  return stages;
}

export function parseAccounts(value) {
  if (!value) return [];
  let accounts;
  try { accounts = JSON.parse(value); } catch { throw new Error('BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS must be valid JSON.'); }
  if (!Array.isArray(accounts) || accounts.length < 1 || accounts.length > MAX_CONCURRENT_USERS) {
    throw new Error('Provide between 1 and ' + MAX_CONCURRENT_USERS + ' dedicated test accounts.');
  }
  const usernames = new Set();
  return accounts.map((item, index) => {
    const username = typeof item?.username === 'string' ? item.username.trim() : '';
    const password = typeof item?.password === 'string' ? item.password : '';
    if (!/^loadtest-[a-z0-9_-]{1,48}$/i.test(username)) throw new Error('Account ' + (index + 1) + ' username must start with loadtest-.');
    if (password.length < 8) throw new Error('Account ' + (index + 1) + ' password must contain at least 8 characters.');
    if (usernames.has(username.toLowerCase())) throw new Error('Test account usernames must be unique.');
    usernames.add(username.toLowerCase());
    return { username, password };
  });
}

export function validateMainTarget(baseValue, mainOriginValue) {
  if (!baseValue || !mainOriginValue) throw new Error('Main Worker origin is required.');
  let base;
  let main;
  try { base = new URL(baseValue); main = new URL(mainOriginValue); }
  catch { throw new Error('Main target must be a valid absolute URL.'); }
  if (base.protocol !== 'https:' || main.protocol !== 'https:') throw new Error('Login load testing requires HTTPS.');
  if (/(^|[.-])qa([.-]|$)/i.test(base.hostname) || /preview-qa/i.test(base.hostname)) throw new Error('QA hosts are not accepted by the Main login runner.');
  if (base.username || base.password || base.search || base.hash || (base.pathname !== '/' && base.pathname !== '')) {
    throw new Error('Configure an origin only; credentials, paths, query strings and fragments are not allowed.');
  }
  if (base.origin !== main.origin || main.origin !== MAIN_WORKER_ORIGIN) throw new Error('Target origin must exactly match the verified BankResaneh Main Worker origin.');
  return base.origin;
}

export async function deriveVerifier(password, challenge) {
  if (challenge.scheme === 'scrypt') {
    if (!/^[a-f0-9]{32}$/i.test(challenge.salt || '') ||
        !Number.isInteger(challenge.n) || challenge.n < 32768 || challenge.n > 262144 ||
        (challenge.n & (challenge.n - 1)) !== 0 || challenge.r !== 8 || challenge.p !== 1) {
      throw new Error('Server returned invalid scrypt parameters.');
    }
    const result = await scrypt(password, Buffer.from(challenge.salt, 'hex'), 32, {
      N: challenge.n, r: challenge.r, p: challenge.p, maxmem: 256 * 1024 * 1024,
    });
    return result.toString('hex');
  }
  if (challenge.scheme === 'sha256-salted') {
    if (typeof challenge.salt !== 'string' || !challenge.salt) throw new Error('Server returned an invalid password salt.');
    return createHash('sha256').update(challenge.salt + password).digest('hex');
  }
  if (challenge.scheme === 'sha256-legacy') return createHash('sha256').update(password).digest('hex');
  throw new Error('Unsupported central password proof scheme.');
}

export function summarize(results) {
  const statuses = {};
  const latencies = results.map((r) => r.totalMs).filter(Number.isFinite).sort((a, b) => a - b);
  for (const result of results) {
    for (const key of ['challengeStatus', 'loginStatus', 'meStatus']) {
      const status = result[key] == null ? 'network_error' : String(result[key]);
      statuses[key] ||= {};
      statuses[key][status] = (statuses[key][status] || 0) + 1;
    }
  }
  const succeeded = results.filter((r) => r.success).length;
  const failed = results.length - succeeded;
  const percentile = (p) => latencies.length ? Number(latencies[Math.min(latencies.length - 1, Math.ceil(p / 100 * latencies.length) - 1)].toFixed(2)) : 0;
  return {
    loginFlows: results.length,
    succeeded,
    failed,
    errorRatePercent: results.length ? Number((failed / results.length * 100).toFixed(2)) : 0,
    averageTotalMs: latencies.length ? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2)) : 0,
    p95TotalMs: percentile(95),
    maxTotalMs: latencies.length ? Number(latencies[latencies.length - 1].toFixed(2)) : 0,
    statuses,
  };
}

export function shouldStop(summary) {
  const entries = Object.values(summary.statuses || {}).flatMap((bucket) => Object.keys(bucket));
  if (entries.some((status) => status === 'network_error')) return 'Network error detected.';
  if (entries.some((status) => ['401', '403', '429'].includes(status))) return 'Authentication, authorization, or rate-limit response detected.';
  if (entries.some((status) => /^5\d\d$/.test(status))) return 'Server-side 5xx response detected.';
  if (entries.some((status) => status !== '200')) return 'Unexpected non-200 response detected.';
  if (summary.loginFlows >= 4 && summary.errorRatePercent >= 5) return 'Error rate reached 5%.';
  if (summary.loginFlows >= 4 && summary.p95TotalMs >= 8000) return 'P95 login-flow latency reached 8 seconds.';
  return null;
}

async function postJson(url, body, timeoutMs) {
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'BankResaneh-Main-Login-LoadTest/1.0' },
      body: JSON.stringify(body),
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await response.json().catch(() => ({}));
    return { response, data, latencyMs: Number((performance.now() - started).toFixed(2)) };
  } catch (error) {
    return { response: null, data: {}, latencyMs: Number((performance.now() - started).toFixed(2)), error: error instanceof Error ? error.name : 'NetworkError' };
  }
}

async function runLoginFlow(origin, account, timeoutMs) {
  const totalStarted = performance.now();
  const challengeResult = await postJson(new URL(CHALLENGE_PATH, origin), { username: account.username }, timeoutMs);
  if (!challengeResult.response?.ok || !challengeResult.data?.challengeId) {
    return { success: false, challengeStatus: challengeResult.response?.status ?? null, loginStatus: null, meStatus: null,
      totalMs: Number((performance.now() - totalStarted).toFixed(2)) };
  }

  let derivedKey;
  try { derivedKey = await deriveVerifier(account.password, challengeResult.data); }
  catch {
    return { success: false, challengeStatus: challengeResult.response.status, loginStatus: null, meStatus: null,
      totalMs: Number((performance.now() - totalStarted).toFixed(2)) };
  }

  const loginResult = await postJson(new URL(LOGIN_PATH, origin), {
    username: account.username, challengeId: challengeResult.data.challengeId, derivedKey,
  }, timeoutMs);
  if (!loginResult.response?.ok || !loginResult.data?.token || loginResult.data?.user?.role !== 'viewer' || loginResult.data?.user?.isSuperAdmin) {
    return { success: false, challengeStatus: challengeResult.response.status, loginStatus: loginResult.response?.status ?? null,
      meStatus: null, totalMs: Number((performance.now() - totalStarted).toFixed(2)) };
  }

  const meStarted = performance.now();
  let meStatus = null;
  try {
    const me = await fetch(new URL(ME_PATH, origin), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + loginResult.data.token, Accept: 'application/json', 'User-Agent': 'BankResaneh-Main-Login-LoadTest/1.0' },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    meStatus = me.status;
    await me.arrayBuffer();
  } catch { meStatus = null; }
  return {
    success: meStatus === 200,
    challengeStatus: challengeResult.response.status,
    loginStatus: loginResult.response.status,
    meStatus,
    challengeMs: challengeResult.latencyMs,
    loginMs: loginResult.latencyMs,
    meMs: Number((performance.now() - meStarted).toFixed(2)),
    totalMs: Number((performance.now() - totalStarted).toFixed(2)),
  };
}

function printHelp() {
  process.stdout.write([
    'BankResaneh Main real login-flow load test',
    '',
    'Dry-run is the default; no request is sent without --execute.',
    'Execution requires --confirm-main, the exact confirmation environment value,',
    'and 1..8 dedicated loadtest-* viewer accounts in BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS.',
    '',
    'The runner exercises POST challenge -> password KDF -> POST login -> GET /me.',
    'It does not create, modify, or delete user accounts.',
    'Max concurrent users per stage: 8 (the server allows 10 active challenges per IP).',
    'Default stages: 1,2,4,8; max 36 login flows across all stages.',
    '',
    'PowerShell:',
    "  $env:BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS = '[{\"username\":\"loadtest-01\",\"password\":\"<test-password>\"}]'",
    '  $env:BANKRESANEH_LOGIN_LOAD_TEST_CONFIRM_MAIN = "' + CONFIRMATION_VALUE + '"',
    '  bun run load:test:main:login --execute --confirm-main --stages 1',
    '',
  ].join('\n'));
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = {
    execute: false, confirmMain: false,
    baseUrl: env.BANKRESANEH_LOGIN_LOAD_TEST_BASE_URL || MAIN_WORKER_ORIGIN,
    mainOrigin: env.BANKRESANEH_LOGIN_LOAD_TEST_MAIN_ORIGIN || MAIN_WORKER_ORIGIN,
    stages: DEFAULT_STAGES, timeoutMs: 15000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--execute') options.execute = true;
    else if (arg === '--confirm-main') options.confirmMain = true;
    else if (arg === '--dry-run') options.execute = false;
    else if (arg === '--base-url') options.baseUrl = argv[++i] || '';
    else if (arg === '--main-origin') options.mainOrigin = argv[++i] || '';
    else if (arg === '--stages') options.stages = parseStages(argv[++i]);
    else if (arg === '--timeout-ms') options.timeoutMs = Number.parseInt(argv[++i], 10);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  if (options.help) { printHelp(); return 0; }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 30000) {
    throw new Error('--timeout-ms must be between 1000 and 30000.');
  }
  let origin = null;
  try { origin = validateMainTarget(options.baseUrl, options.mainOrigin); }
  catch (error) { if (options.execute) throw error; }
  const accounts = parseAccounts(env.BANKRESANEH_LOGIN_LOAD_TEST_ACCOUNTS);
  const requiredAccounts = Math.max(...options.stages);
  process.stdout.write(JSON.stringify({
    mode: options.execute ? 'EXECUTE' : 'DRY-RUN',
    target: origin || 'invalid Main target',
    flow: ['POST challenge', 'derive password proof', 'POST login', 'GET /me'],
    stages: options.stages,
    requiredDedicatedViewerAccounts: requiredAccounts,
    availableDedicatedViewerAccounts: accounts.length,
    maximumLoginFlows: options.stages.reduce((sum, stage) => sum + stage, 0),
    maximumConcurrentUsers: requiredAccounts,
    writes: 'successful logins create sessions and update last_seen; no user records are changed',
  }, null, 2) + '\n');

  if (!options.execute) return 0;
  if (!options.confirmMain || env.BANKRESANEH_LOGIN_LOAD_TEST_CONFIRM_MAIN !== CONFIRMATION_VALUE) {
    throw new Error('Execution blocked: pass --confirm-main and set the exact Main login-test confirmation variable.');
  }
  if (!origin) throw new Error('Execution blocked: exact Main origin has not been validated.');
  if (accounts.length < requiredAccounts) throw new Error('Execution blocked: at least ' + requiredAccounts + ' dedicated test accounts are required.');

  for (const stage of options.stages) {
    const results = await Promise.all(accounts.slice(0, stage).map((account) => runLoginFlow(origin, account, options.timeoutMs)));
    const summary = summarize(results);
    process.stdout.write(JSON.stringify({ virtualUsers: stage, ...summary }) + '\n');
    const stopReason = shouldStop(summary);
    if (stopReason) {
      process.stderr.write('STOP: ' + stopReason + '\n');
      return 2;
    }
  }
  return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === invokedPath) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write('Login load test blocked/failed: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
