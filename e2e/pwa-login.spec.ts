import { test, expect } from '@playwright/test';

test('PWA manifest exposes Persian install metadata and existing app icons', async ({ page, request }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/بانک رسانه/);

  const manifestResponse = await request.get('/manifest.webmanifest');
  expect(manifestResponse.ok()).toBeTruthy();
  const manifest = await manifestResponse.json();
  expect(manifest.name).toBe('بانک رسانه');
  expect(manifest.lang).toBe('fa');
  expect(manifest.dir).toBe('rtl');
  expect(manifest.display).toBe('standalone');
  expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

  for (const icon of manifest.icons) {
    const response = await request.get(icon.src);
    expect(response.ok()).toBeTruthy();
    expect(response.headers()['content-type']).toContain('image/png');
  }
});

test('login screen renders the co-branded footer and serves both client logo assets', async ({ page, request }) => {
  await page.goto('/');
  const footer = page.locator('footer');
  await expect(footer).toBeVisible();
  await expect(footer.getByText('مانیتورینگ مرکز طرح و برنامه سیما')).toBeVisible();
  await expect(footer.getByText('تهیه‌شده برای')).toHaveCount(0);
  await expect(footer.locator('img')).toHaveCount(1);
  await expect(footer.locator('img').first()).toHaveAttribute('src', /client-logo-white\.png/);

  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    const logoSize = await footer.locator('img').boundingBox();
    expect(logoSize).not.toBeNull();
    expect(logoSize!.width).toBeGreaterThanOrEqual(42);
    expect(logoSize!.width).toBeLessThanOrEqual(82);
    await expect(footer.getByText('مانیتورینگ مرکز طرح و برنامه سیما')).toBeVisible();
  }

  for (const asset of ['/client-logo.png', '/client-logo-white.png']) {
    const response = await request.get(asset);
    expect(response.ok()).toBeTruthy();
    expect(response.headers()['content-type']).toContain('image/png');
  }
});

test('service worker and offline fallback are served, and private APIs are excluded from cache logic', async ({ page, request }) => {
  await page.goto('/');
  const swResponse = await request.get('/sw.js');
  expect(swResponse.ok()).toBeTruthy();
  const swSource = await swResponse.text();
  expect(swSource).toContain("request.mode !== 'navigate'");
  expect(swSource).not.toContain('STATIC_PREFIXES');
  expect(swSource).toContain('OFFLINE_URL');

  const offlineResponse = await request.get('/offline.html');
  expect(offlineResponse.ok()).toBeTruthy();
  expect(await offlineResponse.text()).toContain('اتصال به سرور برقرار نیست');

  await expect.poll(async () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    return Boolean(registration?.active || registration?.installing || registration?.waiting);
  }), { timeout: 15_000 }).toBeTruthy();
});

test('login screen shows accessible fields and enforces the 3-minute lockout countdown', async ({ page }) => {
  await page.clock.install();
  await page.route('http://127.0.0.1:3002/api/auth/login', async (route) => {
    await route.fulfill({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'به دلیل تلاش‌های ناموفق، ورود تا 180 ثانیه دیگر قفل است' }),
    });
  });

  await page.goto('/');
  const username = page.getByLabel('نام کاربری');
  const password = page.getByLabel('رمز عبور');
  await expect(username).toBeVisible();
  await expect(password).toBeVisible();
  await username.fill('browser-test');
  await password.fill('incorrect-password');
  await page.getByRole('button', { name: /ورود/ }).click();

  await expect(page.getByText(/زمان باقی‌مانده: 03:00/)).toBeVisible();
  await expect(username).toBeDisabled();
  await expect(password).toBeDisabled();
  await expect(page.getByRole('button', { name: /03:00/ })).toBeDisabled();

  await page.clock.fastForward(1_000);
  await expect(page.getByText(/زمان باقی‌مانده: 02:59/)).toBeVisible();

  await page.clock.runFor(179_000);
  await expect(username).toBeEnabled();
  await expect(password).toBeEnabled();
  await expect(page.getByRole('button', { name: /ورود/ })).toBeEnabled();
  await expect(page.getByText(/زمان باقی‌مانده/)).toHaveCount(0);
});


test('PWA service worker updates immediately and removes the previous shell cache', async ({ page, context }) => {
  let shellVersion = 1;
  await context.route('**/sw.js', async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const updated = source.replace('bankresaneh-shell-v6', `bankresaneh-shell-e2e-v${shellVersion}`);
    await route.fulfill({ response, body: updated });
  });

  await page.goto('/');
  await expect.poll(async () => page.evaluate(() => Boolean(navigator.serviceWorker.controller)), {
    timeout: 15_000,
  }).toBeTruthy();
  await expect.poll(async () => page.evaluate(() => caches.keys()), { timeout: 15_000 })
    .toContain('bankresaneh-shell-e2e-v1');

  shellVersion = 2;
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    await registration?.update();
  });
  await expect.poll(async () => page.evaluate(() => caches.keys()), { timeout: 15_000 })
    .toContain('bankresaneh-shell-e2e-v2');
  await expect.poll(async () => page.evaluate(() => caches.keys()), { timeout: 15_000 })
    .not.toContain('bankresaneh-shell-e2e-v1');
});

test('real offline navigation uses the cached fallback and never serves private API data', async ({ page }) => {
  await page.goto('/');
  await expect.poll(async () => page.evaluate(() => Boolean(navigator.serviceWorker.controller)), {
    timeout: 15_000,
  }).toBeTruthy();

  await page.context().setOffline(true);
  await page.goto('/__bankresaneh_offline_probe__', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('اتصال به سرور برقرار نیست')).toBeVisible();

  const apiWasAvailableOffline = await page.evaluate(async () => {
    try {
      const response = await fetch('/api/health', { cache: 'no-store' });
      return response.ok;
    } catch {
      return false;
    }
  });
  expect(apiWasAvailableOffline).toBe(false);
});
