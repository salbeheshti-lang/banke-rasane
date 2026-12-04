/* eslint @typescript-eslint/no-require-imports: off, @typescript-eslint/no-unused-expressions: off */
/* Full acceptance test against the installed Windows Electron app.
 * The caller launches the executable separately so this script can attach
 * through Chromium DevTools Protocol and exercise the actual packaged UI.
 */
const { chromium, expect } = require('@playwright/test');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ffmpegPath = require('ffmpeg-static');

const API = 'http://127.0.0.1:3002';
const DEVTOOLS = 'http://127.0.0.1:9229';
const ADMIN_PASSWORD = 'SmokeTest!2026';
const FIXTURE_NUM = 987651;
const FIXTURE_NAME = 'BankResaneh Installed Desktop Acceptance Fixture';
const ORG_LABEL = 'مانیتورینگ مرکز طرح و برنامه سیما';
const FIXTURE_IMAGE_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r3sAAAAASUVORK5CYII=';

async function apiRequest(pathname, method = 'GET', body, token) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(API + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

async function waitForPage() {
  const deadline = Date.now() + 90_000;
  let lastError = 'DevTools page not ready';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(DEVTOOLS + '/json/list');
      if (response.ok) {
        const targets = await response.json();
        if (targets.some(target => target.type === 'page' && target.webSocketDebuggerUrl)) return;
      }
      lastError = 'DevTools returned HTTP ' + response.status;
    } catch (error) {
      lastError = error.message;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Installed Electron DevTools did not become ready: ' + lastError);
}

async function run() {
  let browser;
  let token;
  let fixtureCreated = false;
  let videoDir;
  let child;
  try {
    const executable = path.resolve(process.env.BANKRESANEH_EXE || process.argv[2] || path.resolve(__dirname, '..', 'release', 'win-unpacked', 'BankResaneh.exe'));
    child = spawn(executable, ['--disable-gpu', '--no-sandbox', '--remote-debugging-port=9229'], {
      stdio: 'ignore',
      windowsHide: false,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
    });
    child.on('error', error => process.stderr.write('Electron spawn error: ' + error.message + '\\n'));
    const startupDeadline = Date.now() + 90_000;
    let uiReady = false;
    let apiReady = false;
    while (Date.now() < startupDeadline && (!uiReady || !apiReady)) {
      if (child.exitCode !== null) throw new Error('Installed Electron exited during startup with code ' + child.exitCode);
      if (!uiReady) { try { const response = await fetch('http://127.0.0.1:3000/'); uiReady = response.ok; } catch {} }
      if (!apiReady) { try { const response = await fetch(API + '/api/health'); if (response.ok) { const health = await response.json(); apiReady = Number(health.showsCount) > 0; } } catch {} }
      if (!uiReady || !apiReady) await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!uiReady || !apiReady) throw new Error('Installed Electron UI/API did not become ready before acceptance testing.');
    const bootstrapLogin = await apiRequest('/api/auth/login', 'POST', {
      username: 'admin',
      password: 'admin',
    });
    if (!bootstrapLogin.response.ok || !bootstrapLogin.data.token || bootstrapLogin.data.user?.mustChangePassword !== false) {
      throw new Error('Fresh Windows acceptance database must allow the seeded admin to use assigned permissions without forced password rotation: ' + JSON.stringify(bootstrapLogin.data));
    }
    const bootstrapToken = bootstrapLogin.data.token;
    const videoGate = await apiRequest('/api/video/transcode', 'POST', {}, bootstrapToken);
    if (videoGate.response.status === 403 && videoGate.data.error === 'Password change required') {
      throw new Error('Video endpoint is still blocked by forced password rotation: ' + JSON.stringify(videoGate.data));
    }
    const imageGate = await apiRequest('/api/import-image', 'POST', { url: 'not-a-valid-url' }, bootstrapToken);
    if (imageGate.response.status === 403 && imageGate.data.error === 'Password change required') {
      throw new Error('Image import endpoint is still blocked by forced password rotation: ' + JSON.stringify(imageGate.data));
    }

    await waitForPage();
    browser = await chromium.connectOverCDP(DEVTOOLS);
    const context = browser.contexts()[0];
    if (!context) throw new Error('Electron did not expose a browser context through DevTools.');
    const page = context.pages()[0] || await context.newPage();
    const rendererFailures = [];
    page.on('pageerror', error => rendererFailures.push(error.message));
    page.on('crash', () => rendererFailures.push('renderer process crashed'));

    await expect(page.locator('#login-username')).toBeVisible({ timeout: 30_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#login-username').fill('admin');
    await page.locator('#login-password').fill('admin');
    await page.getByRole('button', { name: /ورود/ }).click();

    await expect(page.getByTestId('password-change-required')).toHaveCount(0);
    // Login state is persisted asynchronously after the UI accepts the credentials.
    await page.waitForFunction(() => Boolean(localStorage.getItem('bankresaneh_token')), null, { timeout: 30_000 });
    token = await page.evaluate(() => localStorage.getItem('bankresaneh_token'));
    if (!token) throw new Error('Admin login did not persist its session token.');

    // The organization logo must remain visible and sit to the RIGHT of its
    // Persian label in the RTL header (not merely exist somewhere in the DOM).
    const orgBrand = page.getByTestId('header-organization-brand');
    const orgLogo = orgBrand.getByTestId('header-organization-logo');
    await expect(orgBrand).toBeVisible();
    await expect(orgLogo).toBeVisible();
    const logoBox = await orgLogo.boundingBox();
    const labelBox = await orgBrand.locator('span').boundingBox();
    if (!logoBox || !labelBox || labelBox.x + labelBox.width > logoBox.x + 1) {
      throw new Error('Organization logo must sit to the RIGHT of its Persian label in RTL layout.');
    }

    await apiRequest('/api/shows?num=' + FIXTURE_NUM, 'DELETE', undefined, token);
    const created = await apiRequest('/api/shows', 'POST', {
      num: FIXTURE_NUM,
      name: FIXTURE_NAME,
      category: 'گفتگو',
      source: 'آزمون نصب واقعی ویندوز',
      summary: 'رکورد آزمایشی برای بررسی نسخهٔ نصب‌شده',
      descriptionFa: 'این برنامه فقط برای آزمون پذیرش نصب‌کننده ایجاد شده است.',
      videos: [],
      images: [],
      programImages: [FIXTURE_IMAGE_DATA],
      programLogo: FIXTURE_IMAGE_DATA,
      tags: [],
      decorIncluded: false,
    }, token);
    if (!created.response.ok) throw new Error('Could not create desktop acceptance fixture after login: ' + JSON.stringify(created.data));
    fixtureCreated = true;

    // The app keeps the archive snapshot in React state. A record created
    // directly through the authenticated API is not part of that snapshot
    // until the page reloads; refresh before asserting that the UI can find
    // and render the newly persisted record and its image.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('در حال بارگذاری...', { exact: true }).waitFor({ state: 'detached', timeout: 30_000 });
    await page.locator('#login-username').waitFor({ state: 'detached', timeout: 10_000 });

    const footer = page.locator('[data-testid="app-brand-footer"]');
    await expect(footer).toHaveCount(1);
    await expect(footer).toBeVisible({ timeout: 30_000 });
    await expect(footer.getByRole('img', { name: ORG_LABEL })).toBeVisible();
    await expect(page.locator('header img[alt="' + ORG_LABEL + '"]')).toBeVisible();
    const desktopBrandLayout = await page.locator('[data-testid="header-organization-brand"]').evaluate(el => {
      const logo = el.querySelector('img')?.getBoundingClientRect();
      const label = el.querySelector('span')?.getBoundingClientRect();
      return { logoLeft: logo?.left, logoRight: logo?.right, labelLeft: label?.left, labelRight: label?.right, logoCenterY: logo ? logo.top + logo.height / 2 : undefined, labelCenterY: label ? label.top + label.height / 2 : undefined };
    });
    if (!(desktopBrandLayout.labelRight <= desktopBrandLayout.logoLeft + 1
      && Math.abs(desktopBrandLayout.logoCenterY - desktopBrandLayout.labelCenterY) < 12)) {
      throw new Error('Desktop organization logo must remain visible and aligned with its RTL label: ' + JSON.stringify(desktopBrandLayout));
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('[data-testid="header-organization-brand"] img[alt="' + ORG_LABEL + '"]')).toBeVisible();
    const mobileBrandLayout = await page.locator('[data-testid="header-organization-brand"]').evaluate(el => {
      const logo = el.querySelector('img')?.getBoundingClientRect();
      const label = el.querySelector('span')?.getBoundingClientRect();
      return { logoLeft: logo?.left, logoRight: logo?.right, labelLeft: label?.left, labelRight: label?.right, logoCenterY: logo ? logo.top + logo.height / 2 : undefined, labelCenterY: label ? label.top + label.height / 2 : undefined };
    });
    if (!(mobileBrandLayout.labelRight <= mobileBrandLayout.logoLeft + 1
      && Math.abs(mobileBrandLayout.logoCenterY - mobileBrandLayout.labelCenterY) < 12)) {
      throw new Error('Mobile organization logo must remain visible and aligned with its RTL label: ' + JSON.stringify(mobileBrandLayout));
    }
    await expect(page.locator('[data-testid="mobile-bottom-nav"]')).toBeVisible();
    await expect(footer.getByText(ORG_LABEL)).toBeVisible();

    await page.getByRole('button', { name: 'برنامه‌ها', exact: true }).click();
    // Search the paginated archive; a newly created fixture is not guaranteed
    // to be among the first 60 cards rendered by the initial archive view.
    const archiveSearch = page.getByTestId('archive-search-input');
    await expect(archiveSearch).toBeVisible({ timeout: 30_000 });
    await archiveSearch.fill(FIXTURE_NAME);
    const fixtureHeading = page.getByRole('heading', { name: FIXTURE_NAME, exact: true });
    await expect(fixtureHeading).toBeVisible({ timeout: 30_000 });
    const fixtureCard = page.locator('.premium-show-card').filter({ hasText: FIXTURE_NAME });
    await expect(fixtureCard.locator('img')).toBeVisible();
    await expect.poll(() => fixtureCard.locator('img').evaluate((img) => img.naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
    await fixtureHeading.click();
    await page.getByRole('button', { name: /ویرایش/ }).click();
    await expect(page.getByRole('heading', { name: 'ویرایش برنامه' })).toBeVisible();

    const nameInput = page.locator('label').filter({ hasText: 'نام برنامه *' }).locator('xpath=following-sibling::input');

    // Reproduce the exact editor flow with an image-optimization failure:
    // metadata succeeds, the second request fails, and the form must stay
    // mounted with its existing values intact instead of closing/crashing.
    const autoFetchInput = page.locator('input[placeholder*="IMDb / Wikipedia / Wikimedia Commons"]:visible').last();
    const autoFetchButton = page.locator('.auto-fetch-button:visible').last();
    await expect(autoFetchInput).toBeVisible();
    await expect(autoFetchButton).toBeVisible();
    await autoFetchInput.fill('https://www.imdb.com/title/tt1234567/');
    const autoFetchCdp = await context.newCDPSession(page);
    await autoFetchCdp.send('Network.setBypassServiceWorker', { bypass: true });
    await page.route('**/api/fetch-show-info', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ info: {
        title: 'Imported metadata must not overwrite an existing title',
        description: 'Metadata remains available when the image host fails.',
        programImage: 'https://m.media-amazon.com/images/acceptance-fixture.jpg',
      } }),
    }));
    await page.route('**/api/import-image', route => route.fulfill({
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Acceptance fixture: image optimizer unavailable' }),
    }));
    const rendererFailureCountBeforeAutoFetch = rendererFailures.length;
    const metadataImportPromise = page.waitForResponse(
      response => response.url().includes('/api/fetch-show-info') && response.request().method() === 'POST',
      { timeout: 20_000 },
    );
    const imageImportPromise = page.waitForResponse(
      response => response.url().includes('/api/import-image') && response.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await autoFetchButton.click();
    const metadataImportResponse = await metadataImportPromise;
    const imageImportResponse = await imageImportPromise;
    if (metadataImportResponse.status() !== 200 || imageImportResponse.status() !== 502) {
      throw new Error('Auto-fetch failure fixture returned unexpected responses: ' +
        JSON.stringify({ metadata: metadataImportResponse.status(), image: imageImportResponse.status() }));
    }
    await expect(page.getByRole('heading', { name: 'ویرایش برنامه' })).toBeVisible();
    await expect(nameInput).toHaveValue(FIXTURE_NAME);
    if (rendererFailures.length > rendererFailureCountBeforeAutoFetch) {
      throw new Error('Renderer failed during auto-fetch image error: ' + rendererFailures.slice(rendererFailureCountBeforeAutoFetch).join(' | '));
    }
    await page.unroute('**/api/fetch-show-info');
    await page.unroute('**/api/import-image');

    const editedName = FIXTURE_NAME + ' — ویرایش‌شده';
    await nameInput.fill(editedName);
    const editResponsePromise = page.waitForResponse(
      response => response.url().includes('/api/shows/' + FIXTURE_NUM) && response.request().method() === 'PUT',
      { timeout: 60_000 },
    );
    await page.getByRole('button', { name: /بروزرسانی/ }).click();
    const editResponse = await editResponsePromise;
    if (editResponse.status() !== 200) throw new Error('Installed app edit failed: HTTP ' + editResponse.status() + ' ' + await editResponse.text());
    // AddEditView unmounts ProgramsView; restore the search after navigation
    // because the archive initially renders only its first 60 cards.
    const archiveSearchAfterEdit = page.getByTestId('archive-search-input');
    await expect(archiveSearchAfterEdit).toBeVisible({ timeout: 30_000 });
    await archiveSearchAfterEdit.fill(editedName);
    const editedHeading = page.getByRole('heading', { name: editedName, exact: true });
    await expect(editedHeading).toBeVisible({ timeout: 30_000 });

    await editedHeading.click();
    const pdfResponsePromise = page.waitForResponse(
      response => response.url().includes('/api/export-pdf-file') && response.request().method() === 'POST',
      { timeout: 90_000 },
    );
    await page.getByRole('button', { name: /گزارش PDF/ }).click();
    const pdfResponse = await pdfResponsePromise;
    if (pdfResponse.status() !== 200) throw new Error('Installed app PDF export failed: HTTP ' + pdfResponse.status());
    if (!String(pdfResponse.headers()['content-type'] || '').includes('application/pdf')) {
      throw new Error('Installed app PDF route did not return application/pdf.');
    }
    // Electron's Chromium DevTools protocol can expose an attachment response's
    // headers while returning an empty response.body() for the download stream.
    // Re-fetch the exact authenticated POST payload in the renderer context so
    // the acceptance test validates the bytes delivered by the installed API,
    // rather than mistaking a CDP download-body limitation for a broken PDF.
    const pdfRequestBody = pdfResponse.request().postData();
    if (!pdfRequestBody) throw new Error('Installed app PDF request did not retain its POST body.');
    const submittedPdfPayload = JSON.parse(pdfRequestBody);
    if (!submittedPdfPayload.shows?.[0]?.programLogo?.startsWith('data:image/')) {
      throw new Error('Dedicated programme logo was stripped before reaching the PDF renderer.');
    }
    const pdfBytesInfo = await page.evaluate(async (postData) => {
      const token = localStorage.getItem('bankresaneh_token') || '';
      const response = await fetch('/api/export-pdf-file', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: postData,
        cache: 'no-store',
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const signature = String.fromCharCode(...bytes.subarray(0, 4));
      const pdfSource = new TextDecoder('latin1').decode(bytes);
      return {
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        contentLengthHeader: response.headers.get('content-length') || '',
        bodyBytes: bytes.byteLength,
        signature,
        firstBytes: Array.from(bytes.subarray(0, 24), value => value.toString(16).padStart(2, '0')).join(''),
        embeddedImageCount: (pdfSource.match(/\/Subtype\s*\/Image\b/g) || []).length,
      };
    }, pdfRequestBody);
    console.log('[Installed PDF acceptance]', JSON.stringify(pdfBytesInfo));
    if (pdfBytesInfo.status !== 200 || !pdfBytesInfo.contentType.includes('application/pdf')
      || pdfBytesInfo.signature !== '%PDF' || pdfBytesInfo.bodyBytes < 1000) {
      throw new Error('Installed app PDF endpoint did not return a valid non-empty PDF: ' + JSON.stringify(pdfBytesInfo));
    }
    if (pdfBytesInfo.embeddedImageCount < 2) {
      throw new Error('PDF must embed both the organization logo and the program artwork; found only ' + pdfBytesInfo.embeddedImageCount + ' image object(s).');
    }
    await expect(page.locator('iframe[title="پیش‌نمایش واقعی PDF گزارش"]')).toBeVisible();
    await page.locator('.modal-backdrop').last().getByRole('button').first().click();
    await expect(page.locator('iframe[title="پیش‌نمایش واقعی PDF گزارش"]')).toHaveCount(0);
    await page.getByRole('button', { name: /ویرایش/ }).click();

    if (!ffmpegPath) throw new Error('ffmpeg-static did not provide a Windows binary.');
    videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bankresaneh-installed-video-'));
    const videoPath = path.join(videoDir, 'installed-acceptance-clip.webm');
    const generated = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=2',
      '-an', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
      '-f', 'webm', videoPath,
    ], { encoding: 'utf8', timeout: 60_000 });
    if (generated.status !== 0) throw new Error('Could not create WebM test clip: ' + (generated.stderr || generated.error || 'unknown FFmpeg error'));
    const videoBuffer = fs.readFileSync(videoPath);
    await page.locator('input[type="file"][accept*="video/mp4"]').setInputFiles({
      name: 'installed-acceptance-clip.webm',
      mimeType: 'video/webm',
      buffer: videoBuffer,
    });
    fs.rmSync(videoDir, { recursive: true, force: true });
    videoDir = undefined;
    await expect(page.getByText(/مدت اصلی/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'پردازش و پیش‌نمایش' })).toBeEnabled({ timeout: 30_000 });

    const transcodeResponsePromise = page.waitForResponse(
      response => response.url().includes('/api/video/transcode') && response.request().method() === 'POST',
      { timeout: 120_000 },
    );
    await page.getByRole('button', { name: 'پردازش و پیش‌نمایش' }).click();
    const transcodeResponse = await transcodeResponsePromise;
    if (transcodeResponse.status() !== 200) throw new Error('Installed app video transcode failed: HTTP ' + transcodeResponse.status() + ' ' + await transcodeResponse.text());
    const transcodeData = await transcodeResponse.json();
    if (!/^data:video\/mp4;base64,/.test(transcodeData.dataUrl || '')) {
      throw new Error('Installed app video transcode did not return a Base64 MP4.');
    }
    await expect(page.getByText('پیش‌نمایش خروجی نهایی')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'تأیید و افزودن خروجی به برنامه' }).click();

    const videoSavePromise = page.waitForResponse(
      response => response.url().includes('/api/shows/' + FIXTURE_NUM) && response.request().method() === 'PUT',
      { timeout: 60_000 },
    );
    await page.getByRole('button', { name: /بروزرسانی/ }).click();
    const videoSave = await videoSavePromise;
    if (videoSave.status() !== 200) throw new Error('Installed app could not persist the edited MP4: HTTP ' + videoSave.status() + ' ' + await videoSave.text());

    const persisted = await apiRequest('/api/shows/search?q=' + encodeURIComponent(editedName), 'GET', undefined, token);
    const savedShow = persisted.data.shows?.find(show => Number(show.num) === FIXTURE_NUM);
    if (!savedShow || !savedShow.videos?.some(url => url.startsWith('data:video/mp4;base64,'))) {
      throw new Error('Installed app video clip was not persisted in the local archive database.');
    }

    // Stress the edit view with a real, media-rich archived record. The small
    // fixture above proves CRUD; this second pass catches renderer crashes
    // caused by legacy image/video payloads that only occur on existing shows.
    const archiveRows = [];
    for (let archivePage = 1; archivePage <= 3; archivePage += 1) {
      const pageResult = await apiRequest('/api/shows?page=' + archivePage + '&limit=500', 'GET', undefined, token);
      if (!pageResult.response.ok) throw new Error('Could not inspect archive page ' + archivePage + ' for edit stress testing.');
      archiveRows.push(...(Array.isArray(pageResult.data.shows) ? pageResult.data.shows : []));
    }
    const mediaRichShow = archiveRows
      .filter(show => Number(show.num) !== FIXTURE_NUM)
      .sort((left, right) => ((right.programImages?.length || 0) + (right.images?.length || 0) + (right.videos?.length || 0))
        - ((left.programImages?.length || 0) + (left.images?.length || 0) + (left.videos?.length || 0)))[0];
    if (!mediaRichShow?.name) throw new Error('No existing archive record was available for edit stress testing.');
    await archiveSearchAfterEdit.fill(String(mediaRichShow.name));
    const mediaRichHeading = page.getByRole('heading', { name: String(mediaRichShow.name), exact: true });
    await expect(mediaRichHeading).toBeVisible({ timeout: 30_000 });
    await mediaRichHeading.click();
    await page.getByRole('button', { name: /ویرایش/ }).click();
    await expect(page.getByRole('heading', { name: 'ویرایش برنامه' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('تصاویر دکور و استودیو', { exact: false })).toBeVisible();
    await expect(page.getByText('تصاویر معرفی و پوستر برنامه', { exact: false })).toBeVisible();
    await expect(page.locator('input[type="file"][accept*="image/"]')).toHaveCount(2);
    if (child.exitCode !== null) throw new Error('Electron exited while opening a media-rich existing record editor.');
    await page.getByRole('button', { name: 'انصراف' }).click();
    await expect(page.getByRole('heading', { name: 'ویرایش برنامه' })).toHaveCount(0);

    process.stdout.write('PASS: installed Electron UI verified organization header/footer on desktop and mobile, edit persistence, genuine PDF preview, MP4 trim/transcode, and video persistence.\n');
  } finally {
    if (videoDir && fs.existsSync(videoDir)) fs.rmSync(videoDir, { recursive: true, force: true });
    if (fixtureCreated && token) {
      try { await apiRequest('/api/shows?num=' + FIXTURE_NUM, 'DELETE', undefined, token); }
      catch (error) { process.stderr.write('Could not clean desktop acceptance fixture: ' + error.message + '\n'); }
    }
    if (browser) {
      try { await browser.close(); } catch {}
    }
    if (child?.pid) {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 }); }
      catch (error) { process.stderr.write('Could not stop installed Electron process tree: ' + error.message + '\\n'); try { child.kill(); } catch {} }
    }
  }
}

run().catch(error => {
  process.stderr.write((error.stack || error.message) + '\n');
  process.exitCode = 1;
});
