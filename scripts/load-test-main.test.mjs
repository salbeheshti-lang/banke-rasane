import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_STAGES,
  MAIN_READ_PATH,
  MAIN_WORKER_ORIGIN,
  parseArgs,
  parseStages,
  percentile,
  summarize,
  shouldStopStage,
  validateMainTarget,
} from './load-test-main.mjs';

test('default plan is deliberately limited to low-risk 25/50/100 stages', () => {
  assert.deepEqual(DEFAULT_STAGES, [25, 50, 100]);
  assert.deepEqual(parseArgs([], {}).stages, [25, 50, 100]);
});

test('stages must be increasing and capped at 1000 users', () => {
  assert.deepEqual(parseStages('25,50,100,250,500,750,1000'), [25, 50, 100, 250, 500, 750, 1000]);
  assert.throws(() => parseStages('25,25,50'), /strictly increasing/);
  assert.throws(() => parseStages('1001'), /between 1 and 1000/);
  assert.throws(() => parseArgs(['--stages', '25,50,100,250,500,750,1000', '--requests-per-user', '2'], {}), /hard limit of 5000/);
});

test('Main target must exactly match an explicitly configured HTTPS origin', () => {
  assert.equal(
    validateMainTarget(MAIN_WORKER_ORIGIN, MAIN_WORKER_ORIGIN),
    MAIN_WORKER_ORIGIN,
  );
  assert.throws(
    () => validateMainTarget('https://bankresaneh-visual-preview-qa.ginx11x5frrby9mvb.workers.dev', 'https://bankresaneh-visual-preview-qa.ginx11x5frrby9mvb.workers.dev'),
    /QA hosts/,
  );
  assert.throws(
    () => validateMainTarget(MAIN_WORKER_ORIGIN, 'https://other.example.workers.dev'),
    /does not exactly match/,
  );
  assert.throws(
    () => validateMainTarget('http://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev', 'http://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev'),
    /HTTPS/,
  );
  assert.throws(
    () => validateMainTarget(MAIN_WORKER_ORIGIN + '/api', MAIN_WORKER_ORIGIN),
    /origin only/,
  );
});

test('latency percentiles and summary metrics are deterministic', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);
  const summary = summarize([
    { status: 200, latencyMs: 100 },
    { status: 200, latencyMs: 200 },
    { status: 503, latencyMs: 900 },
    { status: null, latencyMs: 1200 },
  ]);
  assert.equal(summary.requests, 4);
  assert.equal(summary.succeeded, 2);
  assert.equal(summary.failed, 2);
  assert.equal(summary.errorRatePercent, 50);
  assert.equal(summary.statusCounts['200'], 2);
  assert.equal(summary.statusCounts['503'], 1);
  assert.equal(summary.statusCounts.network_error, 1);
  assert.equal(summary.p95Ms, 1200);
});

test('stop policy halts on any 5xx, auth/rate-limit response, high error rate or slow P95', () => {
  assert.match(shouldStopStage({ statusCounts: { '503': 1 }, requests: 1, errorRatePercent: 100, p95Ms: 9000 }) || '', /5xx/);
  assert.match(shouldStopStage({ statusCounts: { '401': 1 }, requests: 1, errorRatePercent: 100, p95Ms: 10 }) || '', /Authentication/);
  assert.match(shouldStopStage({ statusCounts: { '200': 9, '500': 1 }, requests: 10, errorRatePercent: 10, p95Ms: 100 }) || '', /5xx/);
  assert.match(shouldStopStage({ statusCounts: { '200': 9, '404': 1 }, requests: 10, errorRatePercent: 10, p95Ms: 100 }) || '', /5%/);
  assert.match(shouldStopStage({ statusCounts: { '200': 10 }, requests: 10, errorRatePercent: 0, p95Ms: 8000 }) || '', /P95/);
});

test('runner dry-run prints a plan and sends no requests', () => {
  const script = fileURLToPath(new URL('./load-test-main.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [
    script,
    '--dry-run',
    '--base-url', MAIN_WORKER_ORIGIN,
    '--main-origin', MAIN_WORKER_ORIGIN,
  ], {
    encoding: 'utf8',
    env: { ...process.env, BANKRESANEH_LOAD_TEST_TOKEN: '', BANKRESANEH_LOAD_TEST_CONFIRM_MAIN: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.mode, 'DRY-RUN');
  assert.equal(plan.target, MAIN_WORKER_ORIGIN);
  assert.equal(plan.endpoint, MAIN_READ_PATH);
  assert.equal(plan.maximumPlannedRequests, 175);
  assert.equal(plan.writes, 0);
});

test('execution is blocked without the explicit Main confirmation switches', () => {
  const script = fileURLToPath(new URL('./load-test-main.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [
    script,
    '--execute',
    '--base-url', 'https://main.example.workers.dev',
    '--main-origin', 'https://main.example.workers.dev',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      BANKRESANEH_LOAD_TEST_TOKEN: 'a-valid-looking-token-for-test-only',
      BANKRESANEH_LOAD_TEST_CONFIRM_MAIN: '',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--confirm-main/);
});
