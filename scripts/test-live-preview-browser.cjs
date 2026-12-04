/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');
const { chromium } = require('@playwright/test');
const sharp = require('sharp');

const baseURL = (process.env.WORKER_URL || 'https://bankresaneh-visual-preview.bankresaneh.workers.dev').replace(/\/$/, '');
const artifactDir = path.join(process.cwd(), 'artifacts', 'live-preview');
fs.mkdirSync(artifactDir, { recursive: true });
const diagnostics = { url: baseURL, failedRequests: [], badResponses: [], consoleErrors: [], pageErrors: [], runtime: null };

/* PREVIEW_TEST_SELF_CHECK: guard against the previous temporal-dead-zone bug
 * and ensure image imports continue through the same-origin Worker route. */
const browserTestSource = fs.readFileSync(__filename, 'utf8');
const candidateDeclaration = browserTestSource.search(/^\s*let imageCandidate = null;$/m);
const candidateUse = browserTestSource.search(/^\s*assert\.ok\(imageCandidate && imageCandidate\.name/m);
assert.ok(candidateDeclaration >= 0 && candidateUse > candidateDeclaration,
  'imageCandidate must be initialized before any archive-image assertion');
const appSource = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'page.tsx'), 'utf8');
const thumbnailSource = appSource.match(/function getShowThumbnail\(show: TalkShow\):[\s\S]*?\n}\n\nfunction generateThumbnailColors/);
assert.ok(thumbnailSource, 'Archive card thumbnail resolver must exist');
const thumbnailLogic = thumbnailSource[0].replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
assert.equal(thumbnailLogic.includes('decorIncluded'), false,
  'Decor classification flags must never suppress archive-card images');
assert.ok(/show\.hasImage === true \|\| \(show\.hasImage === undefined && !!show\.imageSource\)/.test(thumbnailLogic),
  'The database image endpoint must only be used when the API confirms a BLOB or omits the legacy existence flag');
assert.ok(appSource.includes("fetchWithSessionRecovery('/api/import-image'"),
  'Image import must use the same-origin Worker route with one safe retry for a transient feature 401');
assert.equal(appSource.includes("fetch(getApiUrl('api/import-image')"), false,
  'Image import must not bypass the Worker through the direct API host');
const binaryPdfSource = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'api', 'export-pdf-file', 'route.ts'), 'utf8');
const legacyPdfSource = fs.readFileSync(path.join(process.cwd(), 'src', 'app', 'api', 'export-pdf', 'route.ts'), 'utf8');
assert.equal(/show\.(?:images|programImages)\b/.test(binaryPdfSource), false,
  'Binary PDF content must not read programme/gallery photos');
assert.equal(legacyPdfSource.includes('s.images[0]'), false,
  'Legacy report HTML must not insert programme/gallery photos');
assert.equal(legacyPdfSource.includes('const hasImage = s.images'), false,
  'Legacy report HTML must not branch on programme/gallery photos');
let browser;
let cleanupFixtureNum = null;
let cleanupFixtureToken = null;
let cleanupFixtureBase = '';

(async () => {
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    // Always test a first-visit user. A stale localStorage token must not hide
    // the login screen behind an auth request to a sleeping free API.
    await context.addInitScript(() => {
      // Clear stale state only on the first document load in this tab.
      // The authenticated acceptance test reloads the same page after setting
      // a real token; clearing localStorage on every navigation would erase it.
      if (sessionStorage.getItem('bankresaneh_preview_clean_start') === '1') return;
      localStorage.removeItem('bankresaneh_token');
      localStorage.removeItem('server_url');
      localStorage.removeItem('bankresaneh_lang');
      localStorage.removeItem('bankresaneh_theme');
      sessionStorage.setItem('bankresaneh_preview_clean_start', '1');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on('requestfailed', request => diagnostics.failedRequests.push({
      url: request.url(), error: request.failure()?.errorText || 'request failed',
    }));
    page.on('response', response => {
      if (response.status() >= 400) {
        const pathname = new URL(response.url()).pathname;
        // A 404 means no custom report logo has been uploaded yet; the social
        // preview deliberately falls back to the same official static logo
        // already used by the login and archive header.
        if (pathname === '/api/settings/logo' && response.status() === 404) return;
        diagnostics.badResponses.push({ url: response.url(), status: response.status() });
      }
    });
    page.on('console', message => {
      if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
    });
    page.on('pageerror', error => diagnostics.pageErrors.push({ viewport: 'mobile', message: error.message, stack: error.stack }));

    const response = await page.goto(baseURL + '/', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    assert.ok(response && response.ok(), 'Live Worker root navigation must return HTTP 2xx');

    // This is the state the previous check missed: the app must remove its
    // auth splash and render the actual interactive login form.
    await page.getByText('در حال بارگذاری...', { exact: true }).waitFor({ state: 'detached', timeout: 25_000 });
    const username = page.locator('#login-username');
    const password = page.locator('#login-password');
    await username.waitFor({ state: 'visible', timeout: 10_000 });
    await password.waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByRole('button', { name: /ورود/ }).waitFor({ state: 'visible', timeout: 10_000 });

    // The live deployment must include the organization mark and exact official identity,
    // not merely the BankResaneh product logo.
    const organizationLogo = page.locator('footer img[alt="مانیتورینگ مرکز طرح و برنامه سیما"]');
    await organizationLogo.waitFor({ state: 'visible', timeout: 10_000 });
    assert.match(await organizationLogo.getAttribute('src'), /client-logo-white\.png$/, 'Login must render the official organization logo');
    assert.ok((await page.locator('footer').innerText()).includes('مانیتورینگ مرکز طرح و برنامه سیما'), 'Login footer must show the exact organization identity');
    const mobileLayout = await page.evaluate(() => {
      const logo = document.querySelector('footer img[alt="مانیتورینگ مرکز طرح و برنامه سیما"]');
      const text = [...document.querySelectorAll('footer span')].find(el => el.textContent?.includes('مانیتورینگ مرکز طرح و برنامه سیما'));
      return {
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        organizationLogoVisible: !!logo && logo.getBoundingClientRect().width > 0,
        organizationNameBelowLogo: !!logo && !!text && text.getBoundingClientRect().top >= logo.getBoundingClientRect().bottom - 2,
      };
    });
    assert.equal(mobileLayout.documentWidth, mobileLayout.viewportWidth, 'Mobile login must not overflow horizontally');
    assert.equal(mobileLayout.organizationLogoVisible, true, 'Organization logo must remain visible on mobile login');
    assert.equal(mobileLayout.organizationNameBelowLogo, true, 'Official organization name must be directly below its logo');

    // Prove React hydration and controlled input events, without submitting
    // credentials or touching the authentication endpoint.
    await username.fill('preview-interaction-check');
    assert.equal(await username.inputValue(), 'preview-interaction-check', 'Username input must accept controlled React updates');
    await password.fill('preview-password-check');
    const showPassword = page.getByRole('button', { name: /نمایش رمز/ });
    await showPassword.click();
    assert.equal(await password.getAttribute('type'), 'text', 'Show-password control must update React state');
    await page.getByRole('button', { name: /پنهان کردن رمز/ }).click();
    assert.equal(await password.getAttribute('type'), 'password', 'Hide-password control must update React state');

    // Desktop is a separate required target, not inferred from the mobile test.
    const desktopContext = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    await desktopContext.addInitScript(() => {
      localStorage.removeItem('bankresaneh_token');
      localStorage.removeItem('server_url');
    });
    const desktopPage = await desktopContext.newPage();
    desktopPage.setDefaultTimeout(20_000);
    desktopPage.on('requestfailed', request => diagnostics.failedRequests.push({
      url: request.url(), error: request.failure()?.errorText || 'request failed',
    }));
    desktopPage.on('response', response => {
      if (response.status() >= 400) diagnostics.badResponses.push({ url: response.url(), status: response.status() });
    });
    desktopPage.on('console', message => {
      if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
    });
    desktopPage.on('pageerror', error => diagnostics.pageErrors.push({ viewport: 'desktop', message: error.message, stack: error.stack }));
    const desktopResponse = await desktopPage.goto(baseURL + '/', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    assert.ok(desktopResponse && desktopResponse.ok(), 'Desktop Worker root navigation must return HTTP 2xx');
    await desktopPage.getByText('در حال بارگذاری...', { exact: true }).waitFor({ state: 'detached', timeout: 25_000 });
    await desktopPage.locator('#login-username').waitFor({ state: 'visible', timeout: 10_000 });
    await desktopPage.locator('#login-password').waitFor({ state: 'visible', timeout: 10_000 });
    const desktopLayout = await desktopPage.evaluate(() => {
      const logo = document.querySelector('footer img[alt="مانیتورینگ مرکز طرح و برنامه سیما"]');
      const text = [...document.querySelectorAll('footer span')].find(el => el.textContent?.includes('مانیتورینگ مرکز طرح و برنامه سیما'));
      return {
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        logoVisible: !!logo && logo.getBoundingClientRect().width > 0,
        organizationNameBelowLogo: !!logo && !!text && text.getBoundingClientRect().top >= logo.getBoundingClientRect().bottom - 2,
      };
    });
    assert.equal(desktopLayout.documentWidth, desktopLayout.viewportWidth, 'Desktop login must not overflow horizontally');
    assert.equal(desktopLayout.logoVisible, true, 'Organization logo must be visible on desktop');
    assert.equal(desktopLayout.organizationNameBelowLogo, true, 'Official organization name must be below the logo on desktop');
    await desktopPage.screenshot({ path: path.join(artifactDir, 'preview-browser-desktop.png'), fullPage: true });
    await desktopContext.close();

    // Returning users may have English saved in localStorage. Verify that this
    // preference is applied after hydration instead of changing the first
    // client render and causing React #418 on the deployed Worker.
    const languageContext = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 1280, height: 800 },
    });
    await languageContext.addInitScript(() => {
      localStorage.setItem('bankresaneh_lang', 'en');
      localStorage.removeItem('bankresaneh_token');
      localStorage.removeItem('server_url');
    });
    const languagePage = await languageContext.newPage();
    languagePage.setDefaultTimeout(20_000);
    languagePage.on('pageerror', error => diagnostics.pageErrors.push({
      viewport: 'saved-language', message: error.message, stack: error.stack,
    }));
    const languageResponse = await languagePage.goto(baseURL + '/', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    assert.ok(languageResponse && languageResponse.ok(), 'Saved-language login navigation must return HTTP 2xx');
    await languagePage.locator('#login-username').waitFor({ state: 'visible', timeout: 30_000 });
    await languagePage.waitForFunction(() => document.documentElement.lang === 'en', { timeout: 10_000 });
    assert.equal(await languagePage.locator('#login-username').isVisible(), true, 'Login form must remain interactive with saved English preference');
    await languageContext.close();

    // Exercise the real authenticated archive path when preview credentials
    // are configured as repository secrets. Never guess or brute-force a login.
    const previewUsername = process.env.PREVIEW_ADMIN_USERNAME;
    const previewPassword = process.env.PREVIEW_ADMIN_PASSWORD;
    if (previewUsername && previewPassword) {
      const loginResponse = await fetch(baseURL + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: previewUsername, password: previewPassword }),
      });
      const loginData = await loginResponse.json().catch(() => ({}));
      assert.equal(loginResponse.status, 200, 'Preview admin login must succeed before archive acceptance');
      assert.ok(loginData.token, 'Preview login must return a session token');
      const archiveHeaders = { authorization: 'Bearer ' + loginData.token };

      // Verify the exact same-origin session path used by authHeaders() in the UI.
      await page.evaluate(token => localStorage.setItem('bankresaneh_token', token), loginData.token);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByText('در حال بارگذاری...', { exact: true }).waitFor({ state: 'detached', timeout: 30_000 });
      await page.locator('#login-username').waitFor({ state: 'detached', timeout: 10_000 });
      diagnostics.sessionProbe = await page.evaluate(async () => {
        const token = localStorage.getItem('bankresaneh_token') || '';
        const startedAt = performance.now();
        const response = await fetch('/api/auth/me', {
          headers: { Authorization: 'Bearer ' + token, 'X-BankResaneh-Api-Base': window.location.origin },
          cache: 'no-store',
        });
        const payload = await response.json().catch(() => ({}));
        return {
          tokenPresent: token.length > 0,
          status: response.status,
          durationMs: Math.round(performance.now() - startedAt),
          username: payload.username || null,
          role: payload.role || null,
          permissions: Array.isArray(payload.permissions) ? payload.permissions : [],
          error: payload.error || null,
        };
      });
      assert.equal(diagnostics.sessionProbe.status, 200, 'A token stored by the UI must resolve through same-origin /api/auth/me');


      // Exercise each source type independently through the deployed Worker
      // and its selected API backend, without saving anything to the archive.
      diagnostics.pageMetadata = [];
      diagnostics.imageImportSources = [];

      const importResolvedPageImage = async (label, pageUrl, showName) => {
        const metadataStartedAt = Date.now();
        const metadataResponse = await fetch(baseURL + '/api/fetch-show-info', {
          method: 'POST',
          headers: {
            ...archiveHeaders,
            'content-type': 'application/json',
            'X-BankResaneh-Api-Base': baseURL,
          },
          body: JSON.stringify({
            url: pageUrl,
            category: 'تاک‌شو',
            showName,
            isDecor: false,
          }),
          signal: AbortSignal.timeout(60_000),
        });
        const metadata = await metadataResponse.json().catch(() => ({}));
        const imageUrl = metadata.info?.programImage || metadata.info?.image || metadata.info?.decorImage || '';
        diagnostics.pageMetadata.push({
          source: label,
          status: metadataResponse.status,
          durationMs: Date.now() - metadataStartedAt,
          responseBytes: Buffer.byteLength(JSON.stringify(metadata)),
          title: metadata.info?.title || null,
          imageHost: (() => { try { return new URL(imageUrl).hostname; } catch { return null; } })(),
          error: metadata.error || null,
        });
        assert.equal(metadataResponse.status, 200, label + ' metadata lookup must return HTTP 200');
        assert.ok(/^https:\/\//i.test(imageUrl), label + ' metadata lookup must resolve a usable HTTPS image URL');

        const imageStartedAt = Date.now();
        const imageResponse = await fetch(baseURL + '/api/import-image', {
          method: 'POST',
          headers: {
            ...archiveHeaders,
            'content-type': 'application/json',
            'X-BankResaneh-Api-Base': baseURL,
          },
          body: JSON.stringify({ url: imageUrl }),
          signal: AbortSignal.timeout(60_000),
        });
        const payload = await imageResponse.json().catch(() => ({}));
        const dataUrl = typeof payload.dataUrl === 'string' ? payload.dataUrl : '';
        const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
        const outputBytes = base64 ? Math.floor(base64.length * 3 / 4) : 0;
        diagnostics.imageImportSources.push({
          source: label,
          status: imageResponse.status,
          durationMs: Date.now() - imageStartedAt,
          outputBytes,
          contentType: dataUrl.match(/^data:([^;,]+)/i)?.[1] || null,
          error: payload.error || null,
        });
        assert.equal(imageResponse.status, 200, label + ' resolved image must import successfully');
        assert.ok(dataUrl.startsWith('data:image/webp;base64,'), label + ' must return optimized WebP');
        assert.ok(outputBytes > 0 && outputBytes <= 2 * 1024 * 1024, label + ' output image must be non-empty and <= 2 MiB');
      };

      // Match the UI's actual two-stage page workflow for IMDb, Wikipedia,
      // and Wikimedia Commons; direct image URLs go straight to image import.
      await importResolvedPageImage('IMDb title page', 'https://www.imdb.com/title/tt1628033/', 'Top Gear');
      await importResolvedPageImage('Wikipedia article', 'https://en.wikipedia.org/wiki/Breaking_Bad', 'Breaking Bad');
      await importResolvedPageImage('Wikimedia Commons file page', 'https://commons.wikimedia.org/wiki/File:Wikimedia-logo.svg', 'Wikimedia logo');

      const directImageUrl = 'https://upload.wikimedia.org/wikipedia/commons/thumb/f/fd/De_Wereld_Draait_Door-studio.jpg/1280px-De_Wereld_Draait_Door-studio.jpg';
      const directImageStartedAt = Date.now();
      const directImageResponse = await fetch(baseURL + '/api/import-image', {
        method: 'POST',
        headers: {
          ...archiveHeaders,
          'content-type': 'application/json',
          'X-BankResaneh-Api-Base': baseURL,
        },
        body: JSON.stringify({ url: directImageUrl }),
        signal: AbortSignal.timeout(60_000),
      });
      const directImagePayload = await directImageResponse.json().catch(() => ({}));
      const directDataUrl = typeof directImagePayload.dataUrl === 'string' ? directImagePayload.dataUrl : '';
      const directBase64 = directDataUrl.includes(',') ? directDataUrl.slice(directDataUrl.indexOf(',') + 1) : '';
      const directOutputBytes = directBase64 ? Math.floor(directBase64.length * 3 / 4) : 0;
      diagnostics.imageImportSources.push({
        source: 'Direct Wikimedia image URL',
        status: directImageResponse.status,
        durationMs: Date.now() - directImageStartedAt,
        outputBytes: directOutputBytes,
        contentType: directDataUrl.match(/^data:([^;,]+)/i)?.[1] || null,
        error: directImagePayload.error || null,
      });
      assert.equal(directImageResponse.status, 200, 'Direct image URL must import successfully');
      assert.ok(directDataUrl.startsWith('data:image/webp;base64,'), 'Direct image URL must return optimized WebP');
      assert.ok(directOutputBytes > 0 && directOutputBytes <= 2 * 1024 * 1024, 'Direct image output must be non-empty and <= 2 MiB');

      let totalShows = 0;
      let totalPages = 1;
      const loadedNumbers = new Set();
      let imageCandidate = null;
      let ayureadyCandidate = null;
      let reportImageCandidate = null;
      const imageCandidates = [];
      for (let archivePage = 1; archivePage <= totalPages; archivePage += 1) {
        const response = await fetch(baseURL + '/api/shows?page=' + archivePage + '&limit=500', { headers: archiveHeaders });
        assert.equal(response.status, 200, 'Authenticated preview archive page ' + archivePage + ' must return HTTP 200');
        const payload = await response.json();
        assert.ok(Array.isArray(payload.shows), 'Archive page must contain a shows array');
        payload.shows.forEach(show => {
          loadedNumbers.add(Number(show.num));
          const isRenderableArtwork = value => typeof value === 'string' && (/^https?:\/\//i.test(value) || /^data:image\//i.test(value) || /^\/program-images\/[a-zA-Z0-9._/-]+\.(?:png|jpe?g|webp|gif)$/i.test(value));
          const dedicatedArtwork = Array.isArray(show.programImages) ? [...show.programImages].reverse().find(isRenderableArtwork) : undefined;
          const decorGalleryArtwork = Array.isArray(show.images)
            ? [...show.images].reverse().find(isRenderableArtwork)
            : undefined;
          const hasStoredArtwork = show.hasImage === true || Boolean(show.imageSource);
          const showName = String(show.name || '');
          if (!reportImageCandidate?.num && hasStoredArtwork) reportImageCandidate = { num: Number(show.num), name: showName };
          if (!ayureadyCandidate && showName.toLowerCase().replace(/[\s_-]/g, '').includes('ayuready')) {
            ayureadyCandidate = {
              num: Number(show.num), name: showName,
              decorIncluded: show.decorIncluded,
              decorGalleryImage: Boolean(decorGalleryArtwork),
              programArtwork: Boolean(dedicatedArtwork),
              hasStoredArtwork,
            };
          }
          const candidate = decorGalleryArtwork
            ? { num: Number(show.num), name: showName, source: 'decor-gallery', imageUrl: decorGalleryArtwork }
            : dedicatedArtwork
              ? { num: Number(show.num), name: showName, source: 'programImages', imageUrl: dedicatedArtwork }
              : hasStoredArtwork
                ? { num: Number(show.num), name: showName, source: 'database', imageUrl: '/api/image/' + Number(show.num) }
                : null;
          if (candidate && candidate.name && imageCandidates.length < 8) imageCandidates.push(candidate);
          if (!imageCandidate && candidate) imageCandidate = candidate;
        });
        totalShows = Number(payload.pagination?.total);
        totalPages = Number(payload.pagination?.totalPages) || 1;
        assert.ok(archivePage <= 10, 'Archive pagination exceeded the safety limit');
      }
      assert.equal(loadedNumbers.size, totalShows, 'Archive pages must contain unique program records');
      assert.equal(totalShows, Number(process.env.PREVIEW_EXPECTED_SHOWS || 1302), 'Preview archive must contain the expected number of programs');

      // Create a temporary real MP4-backed show in the live test archive so
      // the saved-program player and full social-post preview are exercised.
      assert.ok(ffmpegPath, 'ffmpeg-static must be available to create the live MP4 fixture');
      const fixtureNum = 990000 + Number(String(process.env.GITHUB_RUN_ID || '99901').slice(-4));
      const fixtureName = 'BankResaneh Live Video Acceptance Fixture ' + fixtureNum;
      const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bankresaneh-live-video-'));
      const fixtureMp4Path = path.join(fixtureDir, 'fixture.mp4');
      try {
        const generatedVideo = spawnSync(ffmpegPath, [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=1',
          '-an', '-c:v', 'libx264', '-preset', 'ultrafast',
          '-pix_fmt', 'yuv420p', '-movflags', '+faststart', fixtureMp4Path,
        ], { encoding: 'utf8', timeout: 30_000 });
        assert.equal(generatedVideo.status, 0, generatedVideo.stderr || 'Could not generate MP4 playback fixture');
        const fixtureMp4 = fs.readFileSync(fixtureMp4Path);
        assert.equal(fixtureMp4.subarray(4, 8).toString('ascii'), 'ftyp', 'Generated fixture must be a real MP4 container');
        const fixtureVideoUrl = 'data:video/mp4;base64,' + fixtureMp4.toString('base64');
        const fixtureImageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=';
        const createFixtureResponse = await fetch(baseURL + '/api/shows', {
          method: 'POST',
          headers: { ...archiveHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            num: fixtureNum,
            name: fixtureName,
            category: 'تاک‌شو',
            descriptionFa: 'رکورد موقت برای آزمون پخش و پیش‌نمایش انتشار',
            images: [],
            programImages: [fixtureImageUrl],
            programLogo: fixtureImageUrl,
            videos: [fixtureVideoUrl],
            tags: [],
            decorIncluded: false,
          }),
        });
        const createdFixture = await createFixtureResponse.json().catch(() => ({}));
        assert.equal(createFixtureResponse.status, 200, 'Temporary video fixture must be created through the live authenticated API');
        cleanupFixtureNum = fixtureNum;
        cleanupFixtureToken = loginData.token;
        cleanupFixtureBase = baseURL;
        assert.equal(createdFixture.num, fixtureNum, 'Live video fixture must be persisted');
      } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }

      if (reportImageCandidate?.num) {
        diagnostics.reportThumbnailAuth = await page.evaluate(async (num) => {
          const token = localStorage.getItem('bankresaneh_token') || '';
          const startedAt = performance.now();
          const response = await fetch('/api/image/' + num, {
            headers: {
              Authorization: 'Bearer ' + token,
              'X-BankResaneh-Api-Base': window.location.origin,
            },
            cache: 'no-store',
          });
          const bytes = await response.arrayBuffer();
          return {
            status: response.status,
            durationMs: Math.round(performance.now() - startedAt),
            contentType: response.headers.get('content-type') || '',
            imageBytes: bytes.byteLength,
          };
        }, reportImageCandidate.num);
        assert.equal(diagnostics.reportThumbnailAuth.status, 200, 'The same stored UI session must authorize PDF report thumbnails');
        assert.ok(diagnostics.reportThumbnailAuth.contentType.startsWith('image/'), 'PDF report thumbnail endpoint must return image bytes');
        assert.ok(diagnostics.reportThumbnailAuth.imageBytes > 0, 'PDF report thumbnail must not be empty');
      } else {
        diagnostics.reportThumbnailAuth = { skipped: true, reason: 'No database-backed legacy image in the live archive; PDF inline program artwork is tested above.' };
      }
      await page.evaluate(token => localStorage.setItem('bankresaneh_token', token), loginData.token);
      const uiPageResponses = Array.from({ length: totalPages }, (_, index) =>
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/shows' && url.searchParams.get('page') === String(index + 1)
            && url.searchParams.get('limit') === '500';
        }, { timeout: 45_000 })
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByText('در حال بارگذاری...', { exact: true }).waitFor({ state: 'detached', timeout: 30_000 });
      await page.locator('#login-username').waitFor({ state: 'detached', timeout: 10_000 });
      const uiResponses = await Promise.all(uiPageResponses);
      assert.deepEqual(uiResponses.map(response => response.status()), Array(totalPages).fill(200), 'Authenticated UI archive requests must all succeed');
      // Next.js keeps an empty #__next-route-announcer__ with role=alert mounted;
      // waiting for every role=alert to detach is invalid even after login succeeds.

      // The authenticated app header is the exact place where the user
      // reported the organization logo missing/misaligned. Verify the live
      // DOM geometry, not only the presence of branding strings in bundles.
      const organizationHeader = page.locator('[data-testid="header-organization-brand"]');
      await organizationHeader.waitFor({ state: 'visible', timeout: 30_000 });
      const headerBrand = await organizationHeader.evaluate(element => {
        const logo = element.querySelector('img[alt="مانیتورینگ مرکز طرح و برنامه سیما"]')?.getBoundingClientRect();
        const label = [...element.querySelectorAll('span')].find(node => node.textContent?.includes('مانیتورینگ مرکز طرح و برنامه سیما'))?.getBoundingClientRect();
        return {
          logoVisible: !!logo && logo.width > 0 && logo.height > 0,
          labelVisible: !!label && label.width > 0 && label.height > 0,
          logoLeft: logo?.left,
          labelRight: label?.right,
          logoCenterY: logo ? logo.top + logo.height / 2 : undefined,
          labelCenterY: label ? label.top + label.height / 2 : undefined,
        };
      });
      assert.equal(headerBrand.logoVisible, true, 'Authenticated app header must show the organization logo');
      assert.equal(headerBrand.labelVisible, true, 'Authenticated app header must show the organization name');
      assert.ok(headerBrand.labelRight <= headerBrand.logoLeft + 1, 'Organization logo must be on the right of the Persian organization name');
      assert.ok(Math.abs(headerBrand.logoCenterY - headerBrand.labelCenterY) < 3, 'Organization logo and name must be vertically centered');
      assert.equal(await page.getByTestId('password-change-required').count(), 0, 'Login must not force a password-change screen');

      // Explicitly reproduce the user's path: Dashboard → Decor genre →
      // Ayuready program card. If the live record contains no artwork at all,
      // record that data gap as PENDING instead of aborting unrelated auth tests.
      assert.ok(ayureadyCandidate, 'Ayuready must exist in the live archive response');
      await page.getByText('دکور برنامه‌ها', { exact: true }).first().click();
      const decorSearch = page.getByTestId('archive-search-input');
      await decorSearch.waitFor({ state: 'visible', timeout: 20_000 });
      await decorSearch.fill(ayureadyCandidate.name);
      const ayureadyCard = page.locator('.premium-show-card').filter({
        has: page.getByRole('heading', { name: ayureadyCandidate.name, exact: true }),
      }).first();
      await ayureadyCard.waitFor({ state: 'visible', timeout: 30_000 });
      if (!ayureadyCandidate.decorGalleryImage && !ayureadyCandidate.programArtwork && !ayureadyCandidate.hasStoredArtwork) {
        diagnostics.ayureadyDecorCard = {
          result: 'PENDING',
          record: ayureadyCandidate,
          reason: 'The live Ayuready record has no gallery image, programme artwork, or stored image BLOB.',
        };
      } else {
        const ayureadyImage = ayureadyCard.locator('img').first();
        await ayureadyImage.waitFor({ state: 'visible', timeout: 20_000 });
        await page.waitForFunction(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0, await ayureadyImage.elementHandle(), { timeout: 30_000 });
        diagnostics.ayureadyDecorCard = {
          result: 'PASS', record: ayureadyCandidate,
          naturalWidth: await ayureadyImage.evaluate(img => img.naturalWidth),
          src: await ayureadyImage.getAttribute('src'),
        };
      }

      // Verify an actual seeded program artwork on the real archive card, not
      // merely that image URLs exist in API payloads. This catches broken
      // /api/image fallbacks and images that never finish decoding in-browser.
      assert.ok(imageCandidate && imageCandidate.name, 'The authenticated archive must expose at least one program with artwork to verify');
      await page.getByRole('button', { name: 'برنامه‌ها', exact: true }).click();
      const imageSearch = page.getByTestId('archive-search-input');
      await imageSearch.waitFor({ state: 'visible', timeout: 20_000 });
      const islamicFilter = page.getByRole('button', { name: '🌍 اسلامی', exact: true });
      const islamicFilterActive = await islamicFilter.evaluate(element => getComputedStyle(element).backgroundImage.includes('linear-gradient'));
      if (islamicFilterActive) await islamicFilter.click();

      await imageSearch.fill(fixtureName);
      const fixtureCard = page.locator('.premium-show-card').filter({
        has: page.getByRole('heading', { name: fixtureName, exact: true }),
      }).first();
      await fixtureCard.waitFor({ state: 'visible', timeout: 20_000 });
      await fixtureCard.click();
      const savedVideoPlayer = page.getByTestId('saved-program-video');
      await savedVideoPlayer.waitFor({ state: 'visible', timeout: 15_000 });
      const savedVideoHandle = await savedVideoPlayer.elementHandle();
      await page.waitForFunction(video => video instanceof HTMLVideoElement && video.readyState >= 1 && video.videoWidth > 0,
        savedVideoHandle, { timeout: 30_000 });
      diagnostics.savedVideoPlayback = { result: 'PASS', fixtureNum: cleanupFixtureNum, playerVisible: true, metadataLoaded: true };

      await page.getByRole('button', { name: /انتشار در شبکه‌های اجتماعی/ }).click();
      await page.getByTestId('social-post-preview-video').waitFor({ state: 'visible', timeout: 15_000 });
      const socialVideoHandle = await page.getByTestId('social-post-preview-video').elementHandle();
      await page.waitForFunction(video => video instanceof HTMLVideoElement && video.readyState >= 1 && video.videoWidth > 0,
        socialVideoHandle, { timeout: 30_000 });
      await page.getByTestId('social-post-preview-cover').waitFor({ state: 'visible', timeout: 15_000 });
      await page.getByTestId('social-post-preview-organization-logo').waitFor({ state: 'visible', timeout: 15_000 });
      await page.getByTestId('social-post-preview-program-logo').waitFor({ state: 'visible', timeout: 15_000 });
      for (const testId of ['social-post-preview-cover', 'social-post-preview-organization-logo', 'social-post-preview-program-logo']) {
        const image = page.getByTestId(testId);
        await page.waitForFunction(element => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0,
          await image.elementHandle(), { timeout: 15_000 });
      }
      diagnostics.socialPostPreview = {
        result: 'PASS',
        videoSlide: true,
        programImageSlide: true,
        organizationLogo: true,
        programLogo: true,
        externalMessageSent: false,
      };
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');

      await imageSearch.fill(imageCandidate.name);
      // Match the exact card heading, not a description that happens to
      // mention this program (the archive search can return related summaries).
      const imageCard = page.locator('.premium-show-card').filter({
        has: page.getByRole('heading', { name: imageCandidate.name, exact: true }),
      }).first();
      await imageCard.waitFor({ state: 'visible', timeout: 30_000 });
      const cardImage = imageCard.locator('img').first();
      diagnostics.programCardImage = { result: 'PENDING', programNum: imageCandidate.num, programName: imageCandidate.name, source: imageCandidate.source, expectedImageUrl: imageCandidate.imageUrl };
      await cardImage.waitFor({ state: 'visible', timeout: 20_000 });
      await page.waitForFunction(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0, await cardImage.elementHandle(), { timeout: 30_000 });
      diagnostics.programCardImage = { result: 'PASS', programNum: imageCandidate.num, programName: imageCandidate.name, naturalWidth: await cardImage.evaluate(img => img.naturalWidth), src: await cardImage.getAttribute('src') };

      // Validate a spread of real archive cards, not just the first image-backed
      // record. This catches partial image regressions hidden by one passing card.
      diagnostics.programCardImages = [];
      for (const candidate of imageCandidates) {
        await imageSearch.fill(candidate.name);
        const candidateCard = page.locator('.premium-show-card').filter({
          has: page.getByRole('heading', { name: candidate.name, exact: true }),
        }).first();
        await candidateCard.waitFor({ state: 'visible', timeout: 20_000 });
        const candidateImage = candidateCard.locator('img').first();
        await candidateImage.waitFor({ state: 'visible', timeout: 15_000 });
        await page.waitForFunction(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0, await candidateImage.elementHandle(), { timeout: 20_000 });
        diagnostics.programCardImages.push({ num: candidate.num, name: candidate.name, source: candidate.source, naturalWidth: await candidateImage.evaluate(img => img.naturalWidth) });
      }
      assert.ok(diagnostics.programCardImages.length >= 5, 'At least five real archive card images must be loaded and decoded');

      // The loop above leaves the search field on the final candidate. Restore
      // the selected editor fixture before locating its card for the auth test.
      await imageSearch.fill(imageCandidate.name);

      // Reproduce a feature endpoint returning 401 while /api/auth/me still
      // confirms the signed-in session. The editor must remain open and must
      // not clear the user's token or return to the login screen.
      const editorCard = page.locator('.premium-show-card').filter({
        has: page.getByRole('heading', { name: imageCandidate.name, exact: true }),
      }).first();
      await editorCard.click();
      await page.getByRole('button', { name: /ویرایش/ }).last().click();
      const autoFetchInput = page.getByPlaceholder('نام برنامه را بالا وارد کنید یا لینک IMDb / Wikipedia / Wikimedia Commons');
      await autoFetchInput.waitFor({ state: 'visible', timeout: 15_000 });

      // A transient feature-level 401 must be retried once when the same
      // stored token still passes /api/auth/me. This prevents a false auth
      // toast from blocking an otherwise valid image/metadata action.
      let metadataRetryAttempts = 0;
      let resolveMetadataRetry;
      const metadataRetryObserved = new Promise(resolve => { resolveMetadataRetry = resolve; });
      await page.route('**/api/fetch-show-info', async route => {
        metadataRetryAttempts += 1;
        if (metadataRetryAttempts === 1) {
          return route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'temporary feature auth mismatch' }),
          });
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ info: {} }),
        });
        resolveMetadataRetry();
      });
      await autoFetchInput.fill('https://www.imdb.com/title/tt0903747/');
      await page.locator('.auto-fetch-button').click();
      await Promise.race([
        metadataRetryObserved,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Feature 401 retry was not attempted')), 15_000)),
      ]);
      assert.equal(metadataRetryAttempts, 2, 'A feature 401 with a valid session must be retried exactly once');
      diagnostics.featureAuthRetry = { result: 'PASS', firstStatus: 401, retryStatus: 200, attempts: metadataRetryAttempts };
      await page.unroute('**/api/fetch-show-info');

      await page.route('**/api/fetch-show-info', route => route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'احراز هویت لازم است' }),
      }));
      await autoFetchInput.fill('https://www.imdb.com/title/tt0903747/');
      await page.locator('.auto-fetch-button').click();
      await page.getByText(/نشست برنامه معتبر است، اما سرویس دریافت اطلاعات/).waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await page.locator('#login-username').count(), 0, 'A feature-level 401 must not log out a user whose /api/auth/me session is valid');
      assert.equal(await page.locator('.auto-fetch-button').count(), 1, 'The edit form must remain open after a failed metadata request');
      diagnostics.editorAuthRecovery = { result: 'PASS', sessionProbe: '200', simulatedFeatureStatus: 401, formRemainedOpen: true };
      await page.unroute('**/api/fetch-show-info');

      // A metadata response may succeed while the subsequent image fetch
      // fails. The newly read text must remain in the form and existing artwork
      // must not be cleared or cause a logout.
      const editNameField = page.getByText('نام برنامه *', { exact: true }).locator('xpath=..').locator('input[type="text"]');
      const existingEditName = await editNameField.inputValue();
      await page.route('**/api/fetch-show-info', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ info: {
          title: 'Editor image-failure preservation fixture',
          description: 'Metadata is applied before image optimization.',
          programImage: 'https://images.example.test/editor-fixture.jpg',
          decorImage: 'https://images.example.test/editor-fixture.jpg',
        } }),
      }));
      await page.route('**/api/import-image', route => route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'احراز هویت لازم است' }),
      }));
      await autoFetchInput.fill('https://www.imdb.com/title/tt0903747/');
      await page.locator('.auto-fetch-button').click();
      await page.getByText(/نشست برنامه معتبر است، اما سرویس دریافت تصویر/).waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await page.locator('#login-username').count(), 0, 'An image import 401 must not log out a user with a valid session');
      assert.equal(await page.locator('.auto-fetch-button').count(), 1, 'Image import failure must leave the edit form open');
      assert.equal(await editNameField.inputValue(), existingEditName, 'Image import failure must preserve the existing program name');
      diagnostics.editorImageFailureRecovery = { result: 'PASS', existingFormStatePreserved: true, existingArtworkPreserved: true, formRemainedOpen: true };
      await page.unroute('**/api/fetch-show-info');
      await page.unroute('**/api/import-image');

      // The transient retry fixture contributes one 401, while the two
      // persistent failure fixtures each contribute an initial and retry 401.
      // Exclude exactly those five deliberate responses from global diagnostics.
      const expectedFeature401Paths = [
        '/api/fetch-show-info',
        '/api/fetch-show-info',
        '/api/fetch-show-info',
        '/api/import-image',
        '/api/import-image',
      ];
      const expectedFeature401Responses = diagnostics.badResponses.filter((entry) => {
        if (entry.status !== 401) return false;
        try {
          return expectedFeature401Paths.includes(new URL(entry.url).pathname);
        } catch {
          return false;
        }
      });
      assert.deepEqual(
        expectedFeature401Responses.map((entry) => new URL(entry.url).pathname).sort(),
        [...expectedFeature401Paths].sort(),
        'All expected initial/retry feature-level 401 responses must be observed',
      );
      diagnostics.expectedFeature401Responses = expectedFeature401Responses;
      diagnostics.badResponses = diagnostics.badResponses.filter((entry) => !expectedFeature401Responses.includes(entry));

      const expected401ConsoleErrors = diagnostics.consoleErrors.filter((message) => message.includes('status of 401 (Unauthorized)'));
      assert.equal(expected401ConsoleErrors.length, 5, 'Only the five deliberate initial/retry feature-level 401s may produce HTTP console errors');
      diagnostics.expectedFeature401ConsoleErrors = expected401ConsoleErrors;
      diagnostics.consoleErrors = diagnostics.consoleErrors.filter((message) => !expected401ConsoleErrors.includes(message));

      // Reproduce the user's single-select and multi-select report exports
      // against the live Worker after a real authenticated login.
      const pdfProgramLogoA = 'data:image/png;base64,' + (await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 30, g: 120, b: 80 } },
      }).png().toBuffer()).toString('base64');
      const pdfProgramLogoB = 'data:image/png;base64,' + (await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 90, b: 160 } },
      }).png().toBuffer()).toString('base64');
      const pdfAcceptance = await page.evaluate(async ({ token, logoA, logoB }) => {
        const makeShow = (num, name, logo) => ({
          num, name, category: 'گفتگو', country: 'بین‌المللی', year: '2024',
          descriptionFa: 'رکورد آزمایشی برای بررسی قالب PDF در پریویو.',
          summary: 'آزمون قالب گزارش',
          elements: [], materials: [], images: [], programImages: [], programLogo: logo, videos: [], tags: [],
        });
      const runExport = async (label, shows) => {
          const startedAt = performance.now();
          const response = await fetch('/api/export-pdf-file', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + token,
              'X-BankResaneh-Api-Base': window.location.origin,
              'X-BankResaneh-Debug-Auth': '1',
            },
            body: JSON.stringify({
              shows,
              title: 'آزمون احراز هویت PDF',
              organization: 'مانیتورینگ مرکز طرح و برنامه سیما',
              reportText: 'آزمون خودکار مسیر گزارش‌گیری',
            }),
          });
          const buffer = await response.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          return {
            label,
            status: response.status,
            contentType: response.headers.get('content-type') || '',
            durationMs: Math.round(performance.now() - startedAt),
            byteLength: bytes.byteLength,
            signature: new TextDecoder().decode(bytes.subarray(0, 4)),
            imageObjectCount: (new TextDecoder().decode(bytes).match(/\/Subtype\s*\/Image/g) || []).length,
            authDebug: response.headers.get('x-bankresaneh-auth-debug') || '',
            errorBody: response.ok ? '' : new TextDecoder().decode(bytes.subarray(0, 1200)),
          };
        };
        const singleShows = [makeShow(990001, 'PDF Single Acceptance', logoA)];
        const multipleShows = [
          makeShow(990001, 'PDF Multi Acceptance A', logoA),
          makeShow(990002, 'PDF Multi Acceptance B', logoB),
        ];
        const single = await runExport('single', singleShows);
        const multiple = await runExport('multiple', multipleShows);
        // Programme/gallery photos must never be embedded in report pages.
        // Inject unique photo data URLs while keeping the fixed programme logos
        // unchanged; image-object counts must remain identical.
        const photoA = 'data:image/png;base64,' + logoA.split(',')[1];
        const photoB = 'data:image/png;base64,' + logoB.split(',')[1];
        const photoShows = multipleShows.map((show, index) => ({
          ...show,
          images: [index === 0 ? photoA : photoB],
          programImages: [index === 0 ? photoB : photoA],
        }));
        const withProgrammePhotos = await runExport('photos-injected', photoShows);
        return { single, multiple, withProgrammePhotos };
      }, { token: loginData.token, logoA: pdfProgramLogoA, logoB: pdfProgramLogoB });
      diagnostics.pdfExport = pdfAcceptance;
      for (const result of [pdfAcceptance.single, pdfAcceptance.multiple, pdfAcceptance.withProgrammePhotos]) {
        assert.equal(result.status, 200, 'Authenticated ' + result.label + ' PDF export must return HTTP 200');
        assert.ok(result.contentType.toLowerCase().includes('application/pdf'), result.label + ' PDF must return application/pdf');
        assert.equal(result.signature, '%PDF', result.label + ' PDF must have a valid PDF signature');
        assert.ok(result.byteLength > 1000, result.label + ' PDF must not be empty or truncated');
      }
      assert.equal(
        pdfAcceptance.withProgrammePhotos.imageObjectCount,
        pdfAcceptance.multiple.imageObjectCount,
        'Adding programme/gallery photos must not add any image objects to the PDF; only fixed template logos are allowed',
      );
      diagnostics.authenticatedArchive = {
        result: 'PASS',
        totalShows,
        totalPages,
        uniqueProgramNumbers: loadedNumbers.size,
        uiPageResponses: uiResponses.map(response => response.status()),
        authenticatedHeader: headerBrand,
      };
    } else {
      diagnostics.authenticatedArchive = { result: 'NOT_RUN', reason: 'Set PREVIEW_ADMIN_USERNAME and PREVIEW_ADMIN_PASSWORD GitHub Actions secrets to verify the authenticated archive in the live preview.' };
      console.warn('Authenticated archive acceptance NOT RUN: preview admin secrets are not configured.');
    }

    diagnostics.runtime = await page.evaluate(() => ({
      title: document.title,
      readyState: document.readyState,
      loginForm: Boolean(document.querySelector('#login-username') && document.querySelector('#login-password')),
      loadingSplashVisible: [...document.querySelectorAll('span')].some(el => el.textContent?.trim() === 'در حال بارگذاری...'),
      scriptCount: [...document.scripts].filter(script => script.src).length,
      usernameValue: document.querySelector('#login-username')?.value,
      passwordToggleType: document.querySelector('#login-password')?.type,
    }));
    assert.equal(diagnostics.runtime.loadingSplashVisible, false, 'Auth loading splash must be gone');
    assert.ok(diagnostics.runtime.scriptCount > 0, 'Compiled JavaScript chunks must be present');
    assert.deepEqual(diagnostics.pageErrors, [], 'No uncaught browser runtime errors');
    assert.deepEqual(diagnostics.consoleErrors, [], 'No browser console errors');
    assert.deepEqual(diagnostics.failedRequests, [], 'No failed browser requests');
    assert.deepEqual(diagnostics.badResponses, [], 'No HTTP error responses');

    await page.screenshot({ path: path.join(artifactDir, 'preview-browser.png'), fullPage: true });
    diagnostics.result = 'PASS';
    console.log(JSON.stringify(diagnostics, null, 2));
    fs.writeFileSync(path.join(artifactDir, 'diagnostics.json'), JSON.stringify(diagnostics, null, 2));
    await context.close();
  } catch (error) {
    diagnostics.result = 'FAIL';
    diagnostics.error = error.stack || error.message;
    if (browser) {
      try {
        const pages = browser.contexts().flatMap(context => context.pages());
        if (pages[0]) {
          diagnostics.dom = await pages[0].locator('body').innerText({ timeout: 3_000 }).catch(() => 'DOM unavailable');
          await pages[0].screenshot({ path: path.join(artifactDir, 'preview-browser-failure.png'), fullPage: true, timeout: 10_000 }).catch(() => {});
        }
      } catch {}
    }
    fs.writeFileSync(path.join(artifactDir, 'diagnostics.json'), JSON.stringify(diagnostics, null, 2));
    console.error(JSON.stringify(diagnostics, null, 2));
    throw error;
  } finally {
    if (cleanupFixtureNum && cleanupFixtureToken && cleanupFixtureBase) {
      await fetch(cleanupFixtureBase + '/api/shows/' + cleanupFixtureNum, {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + cleanupFixtureToken },
      }).catch(() => {});
    }
    if (browser) await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
