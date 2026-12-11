import assert from 'node:assert/strict';
import { api } from '../src/lib/api.ts';

const originalFetch = globalThis.fetch;
try {
  const created = { num: 2048, name: 'برنامه آزمایشی' };
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), '/api/central/v1/shows');
    assert.equal(init?.method, 'POST');
    return new Response(JSON.stringify({ success: true, show: created }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  assert.deepEqual(await api.createShowCentral(created), created);

  const updated = { ...created, name: 'برنامه ویرایش‌شده' };
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), '/api/central/v1/shows/2048');
    assert.equal(init?.method, 'PUT');
    return new Response(JSON.stringify({ success: true, show: updated, changedFields: ['name'] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  assert.deepEqual(await api.updateShowCentral(2048, updated), updated);

  globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), {
    status: 201,
    headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(() => api.createShowCentral(created), /پاسخ سرور پس از ثبت برنامه معتبر نیست/);

  process.stdout.write('PASS: central create/update return the show object, not the {success, show} envelope; malformed success is rejected safely.\\n');
} finally {
  globalThis.fetch = originalFetch;
}
