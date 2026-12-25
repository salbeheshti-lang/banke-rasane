#!/usr/bin/env node
/**
 * BankResaneh Main read-only load-test harness.
 *
 * Safety contract:
 * - Dry-run is the default; no request is sent without --execute.
 * - Execution requires an exact Main origin, --confirm-main, a confirmation
 *   environment variable, and a bearer token supplied through the environment.
 * - Only the bounded, read-only shows-list endpoint is exercised.
 * - Each virtual user sends one request by default; no writes or uploads occur.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const DEFAULT_STAGES = Object.freeze([25, 50, 100]);
export const MAX_VIRTUAL_USERS = 1000;
export const MAX_REQUESTS_PER_USER = 5;
export const MAX_TOTAL_REQUESTS = 5000;
export const MAIN_WORKER_ORIGIN = 'https://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev';
export const MAIN_READ_PATH = '/api/central/v1/shows?page=1&limit=10';
export const CONFIRMATION_VALUE = 'I_ACCEPT_READ_ONLY_MAIN_LOAD';

export function parseStages(value) {
  const stages = String(value || DEFAULT_STAGES.join(','))
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10));
  if (!stages.length || stages.some((value) => !Number.isInteger(value) || value < 1 || value > MAX_VIRTUAL_USERS)) {
    throw new Error(`Stages must be comma-separated integers between 1 and ${MAX_VIRTUAL_USERS}.`);
  }
  if (stages.some((value, index) => index > 0 && value <= stages[index - 1])) {
    throw new Error('Stages must be strictly increasing.');
  }
  return stages;
}

export function validateMainTarget(baseValue, mainOriginValue) {
  if (!baseValue || !mainOriginValue) {
    throw new Error('Set BANKRESANEH_LOAD_TEST_BASE_URL and BANKRESANEH_LOAD_TEST_MAIN_ORIGIN to the exact Main Worker origin.');
  }
  let base;
  let main;
  try {
    base = new URL(baseValue);
    main = new URL(mainOriginValue);
  } catch {
    throw new Error('Main target must be a valid absolute URL.');
  }
  if (base.protocol !== 'https:' || main.protocol !== 'https:') {
    throw new Error('Load testing requires HTTPS.');
  }
  if (/(^|[.-])qa([.-]|$)/i.test(base.hostname) || /preview-qa/i.test(base.hostname)) {
    throw new Error('QA hosts are not accepted by the Main load-test runner.');
  }
  if (base.username || base.password || base.search || base.hash || (base.pathname !== '/' && base.pathname !== '')) {
    throw new Error('Configure an origin only; credentials, paths, query strings and fragments are not allowed.');
  }
  if (base.origin !== main.origin || main.origin !== MAIN_WORKER_ORIGIN) {
    throw new Error('Target origin must exactly match the verified BankResaneh Main Worker origin.');
  }
  return base.origin;
}

export function percentile(values, percentileValue) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentileValue / 100) * sorted.length) - 1));
  return Number(sorted[index].toFixed(2));
}

export function summarize(results) {
  const latencies = results.map((item) => item.latencyMs).filter(Number.isFinite);
  const statusCounts = {};
  for (const item of results) {
    const key = item.status ? String(item.status) : 'network_error';
    statusCounts[key] = (statusCounts[key] || 0) + 1;
  }
  const succeeded = results.filter((item) => item.status === 200).length;
  const failed = results.length - succeeded;
  const average = latencies.length
    ? Number((latencies.reduce((sum, value) => sum + value, 0) / latencies.length).toFixed(2))
    : 0;
  return {
    requests: results.length,
    succeeded,
    failed,
    errorRatePercent: results.length ? Number(((failed / results.length) * 100).toFixed(2)) : 0,
    averageMs: average,
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.length ? Number(Math.max(...latencies).toFixed(2)) : 0,
    statusCounts,
  };
}

export function parseArgs(argv, env = process.env) {
  const options = {
    execute: false,
    confirmMain: false,
    baseUrl: env.BANKRESANEH_LOAD_TEST_BASE_URL || MAIN_WORKER_ORIGIN,
    mainOrigin: env.BANKRESANEH_LOAD_TEST_MAIN_ORIGIN || MAIN_WORKER_ORIGIN,
    stages: DEFAULT_STAGES,
    requestsPerUser: 1,
    rampUpMs: 1000,
    timeoutMs: 15000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--execute') options.execute = true;
    else if (arg === '--confirm-main') options.confirmMain = true;
    else if (arg === '--dry-run') options.execute = false;
    else if (arg === '--base-url') options.baseUrl = argv[++index] || '';
    else if (arg === '--main-origin') options.mainOrigin = argv[++index] || '';
    else if (arg === '--stages') options.stages = parseStages(argv[++index]);
    else if (arg === '--requests-per-user') options.requestsPerUser = Number.parseInt(argv[++index], 10);
    else if (arg === '--ramp-up-ms') options.rampUpMs = Number.parseInt(argv[++index], 10);
    else if (arg === '--timeout-ms') options.timeoutMs = Number.parseInt(argv[++index], 10);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.requestsPerUser) || options.requestsPerUser < 1 || options.requestsPerUser > MAX_REQUESTS_PER_USER) {
    throw new Error(`--requests-per-user must be between 1 and ${MAX_REQUESTS_PER_USER}.`);
  }
  if (!Number.isInteger(options.rampUpMs) || options.rampUpMs < 0 || options.rampUpMs > 30000) {
    throw new Error('--ramp-up-ms must be between 0 and 30000.');
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 30000) {
    throw new Error('--timeout-ms must be between 1000 and 30000.');
  }
  const plannedRequests = options.stages.reduce((sum, stage) => sum + stage * options.requestsPerUser, 0);
  if (plannedRequests > MAX_TOTAL_REQUESTS) {
    throw new Error(`The plan exceeds the hard limit of ${MAX_TOTAL_REQUESTS} total requests.`);
  }
  return options;
}

export function shouldStopStage(summary) {
  if (summary.statusCounts['401'] || summary.statusCounts['403'] || summary.statusCounts['429']) return 'Authentication or rate-limit response detected.';
  if (Object.keys(summary.statusCounts).some((status) => /^5\d\d$/.test(status))) return 'Server-side 5xx response detected.';
  if (summary.requests >= 10 && summary.errorRatePercent >= 5) return 'Error rate reached 5%.';
  if (summary.requests >= 10 && summary.p95Ms >= 8000) return 'P95 latency reached 8 seconds.';
  return null;
}

async function runOneRequest(origin, token, timeoutMs) {
  const started = performance.now();
  try {
    const response = await fetch(new URL(MAIN_READ_PATH, origin), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'Cache-Control': 'no-cache',
        'User-Agent': 'BankResaneh-Main-LoadTest/1.0',
      },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Consume the response so timings include transfer, but never log archive data.
    await response.arrayBuffer();
    return { status: response.status, latencyMs: Number((performance.now() - started).toFixed(2)) };
  } catch (error) {
    return {
      status: null,
      latencyMs: Number((performance.now() - started).toFixed(2)),
      error: error instanceof Error ? error.name : 'NetworkError',
    };
  }
}

async function runStage(origin, token, vus, options) {
  const results = [];
  let halt = false;
  const users = Array.from({ length: vus }, async (_, userIndex) => {
    const delay = vus > 1 ? Math.floor((userIndex / (vus - 1)) * options.rampUpMs) : 0;
    if (delay) await sleep(delay);
    for (let requestIndex = 0; requestIndex < options.requestsPerUser && !halt; requestIndex += 1) {
      const result = await runOneRequest(origin, token, options.timeoutMs);
      results.push(result);
      if ([401, 403, 429].includes(result.status) || (result.status !== 200 && result.status >= 500)) {
        halt = true;
      }
    }
  });
  await Promise.all(users);
  const summary = summarize(results);
  return { virtualUsers: vus, ...summary, stopReason: shouldStopStage(summary) };
}

function printHelp() {
  process.stdout.write([
    'BankResaneh Main read-only load test',
    '',
    'Dry-run is the default. No network request is sent without --execute.',
    '',
    'Required for execution:',
    `  Main origin is pinned to ${MAIN_WORKER_ORIGIN}`,
    '  Optional: BANKRESANEH_LOAD_TEST_BASE_URL and BANKRESANEH_LOAD_TEST_MAIN_ORIGIN must match that exact origin.',
    '  BANKRESANEH_LOAD_TEST_TOKEN=<short-lived bearer token>',
    `  BANKRESANEH_LOAD_TEST_CONFIRM_MAIN=${CONFIRMATION_VALUE}`,
    '  --execute --confirm-main',
    '',
    'Options:',
    '  --stages 25,50,100       Strictly increasing VU stages (max 1000)',
    '  --requests-per-user 1    1..5 requests per virtual user (default 1)',
    '  --ramp-up-ms 1000        Spread starts across this window (max 30000)',
    '  --timeout-ms 15000       Per-request timeout (1000..30000)',
    '',
    'Only GET /api/central/v1/shows?page=1&limit=10 is called. No writes,',
    'uploads, deletes, report generation, or D1 health COUNT queries are made.',
    'Default stages are deliberately limited to 25, 50 and 100 users.',
    '',
  ].join('\n'));
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv, env);
  if (options.help) {
    printHelp();
    return 0;
  }

  let origin = null;
  try {
    if (options.baseUrl || options.mainOrigin) {
      origin = validateMainTarget(options.baseUrl, options.mainOrigin);
    }
  } catch (error) {
    if (options.execute) throw error;
    process.stdout.write(`DRY-RUN target validation: ${error.message}\n`);
  }

  const totalRequests = options.stages.reduce((sum, stage) => sum + stage * options.requestsPerUser, 0);
  process.stdout.write(JSON.stringify({
    mode: options.execute ? 'EXECUTE' : 'DRY-RUN',
    target: origin || 'not configured',
    endpoint: MAIN_READ_PATH,
    stages: options.stages,
    requestsPerUser: options.requestsPerUser,
    maximumPlannedRequests: totalRequests,
    rampUpMs: options.rampUpMs,
    timeoutMs: options.timeoutMs,
    writes: 0,
  }, null, 2) + '\n');

  if (!options.execute) return 0;

  if (!options.confirmMain || env.BANKRESANEH_LOAD_TEST_CONFIRM_MAIN !== CONFIRMATION_VALUE) {
    throw new Error('Execution blocked: pass --confirm-main and set the exact Main-load confirmation environment variable.');
  }
  const token = env.BANKRESANEH_LOAD_TEST_TOKEN;
  if (!token || token.length < 20) {
    throw new Error('Execution blocked: BANKRESANEH_LOAD_TEST_TOKEN is missing or too short.');
  }
  if (!origin) throw new Error('Execution blocked: exact Main origin has not been validated.');

  process.stdout.write('Starting read-only Main stages. Stop with Ctrl+C at any time.\n');
  for (const stage of options.stages) {
    const result = await runStage(origin, token, stage, options);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.stopReason) {
      process.stderr.write(`STOP: ${result.stopReason}\n`);
      return 2;
    }
  }
  return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === invokedPath) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`Load test blocked/failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
