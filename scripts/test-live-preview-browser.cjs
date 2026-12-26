/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

const baseURL = (process.env.WORKER_URL || 'https://bankresaneh-visual-preview.bankresaneh.workers.dev').replace(/\/$/, '');
const artifactDir = path.join(process.cwd(), 'artifacts', 'live-preview');
fs.mkdirSync(artifactDir, { recursive: true });
const diagnostics = { url: baseURL, failedRequests: [], badResponses: [], consoleErrors: [], pageErrors: [], runtime: null };
let browser;

(async () => {
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    // Always test a first-visit user. A stale localStorage token must not hide
    // the login screen behind an auth request to a sleeping free API.
    await context.addInitScript(() => {
      // Clear stale first-visit state once per browser tab, not on every
      // navigation. The authenticated archive check reloads this page after
      // storing a fresh token and must be allowed to keep that token.
      if (sessionStorage.getItem('__bankresaneh_preview_cleaned') !== '1') {
        localStorage.removeItem('bankresaneh_token');
        localStorage.removeItem('server_url');
        localStorage.removeItem('bankresaneh_lang');
        localStorage.removeItem('bankresaneh_theme');
        sessionStorage.setItem('__bankresaneh_preview_cleaned', '1');
      }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on('requestfailed', request => diagnostics.failedRequests.push({
      url: request.url(), error: request.failure()?.errorText || 'request failed',
    }));
    page.on('response', response => {
      if (response.status() >= 400) diagnostics.badResponses.push({ url: response.url(), status: response.status() });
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
    await desktopContext.grantPermissions(['clipboard-read', 'clipboard-write']);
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

    // Exercise actual desktop mouse clicks and OS-style clipboard copy/paste.
    const desktopUsername = desktopPage.locator('#login-username');
    const desktopPassword = desktopPage.locator('#login-password');
    const pasteValue = 'bankresaneh-desktop-paste-check';
    await desktopPage.evaluate(async value => navigator.clipboard.writeText(value), pasteValue);
    await desktopUsername.click();
    await desktopPage.keyboard.press('Control+V');
    assert.equal(await desktopUsername.inputValue(), pasteValue, 'Desktop mouse focus and clipboard paste must work in the username field');
    const copyValue = 'bankresaneh-desktop-copy-check';
    await desktopUsername.fill(copyValue);
    await desktopUsername.selectText();
    await desktopPage.keyboard.press('Control+C');
    const copiedValue = await desktopPage.evaluate(() => navigator.clipboard.readText());
    assert.equal(copiedValue, copyValue, 'Desktop clipboard copy must preserve selected text');
    await desktopUsername.fill('');
    await desktopPassword.fill('desktop-password-toggle-check');
    await desktopPage.getByRole('button', { name: /نمایش رمز/ }).click();
    assert.equal(await desktopPassword.getAttribute('type'), 'text', 'Desktop mouse click must reveal password');
    await desktopPage.getByRole('button', { name: /پنهان کردن رمز/ }).click();
    assert.equal(await desktopPassword.getAttribute('type'), 'password', 'Desktop mouse click must hide password');
    diagnostics.desktopClipboardAndMouse = { result: 'PASS', paste: true, copy: true, mouseClick: true };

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
    const previewUsername = 'admin';
    // Use exactly one configured QA credential per run. Trying multiple
    // passwords can trigger the API's intentional IP lockout and is not a
    // valid way to discover which secret is current.
    const previewPassword = process.env.BANKRESANEH_ADMIN_PASSWORD || process.env.PREVIEW_ADMIN_PASSWORD;
    const credentialSource = process.env.BANKRESANEH_ADMIN_PASSWORD ? 'BANKRESANEH_ADMIN_PASSWORD' : 'PREVIEW_ADMIN_PASSWORD';
    if (previewPassword) {
      const challengeResponse = await fetch(baseURL + '/api/central/v1/auth/challenge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: previewUsername }),
      });
      const challengeData = await challengeResponse.json().catch(() => ({}));
      if (!challengeResponse.ok || !challengeData.challengeId) {
        throw new Error('Central D1 login challenge failed: HTTP ' + challengeResponse.status + '; ' + (challengeData.error || 'missing challenge'));
      }
      let derivedKey;
      if (challengeData.scheme === 'scrypt') {
        const verifier = crypto.scryptSync(
          previewPassword,
          Buffer.from(challengeData.salt, 'hex'),
          32,
          { N: challengeData.n, r: challengeData.r, p: challengeData.p, maxmem: 256 * 1024 * 1024 },
        );
        derivedKey = verifier.toString('hex');
      } else if (challengeData.scheme === 'sha256-salted') {
        derivedKey = crypto.createHash('sha256').update(String(challengeData.salt) + previewPassword).digest('hex');
      } else if (challengeData.scheme === 'sha256-legacy') {
        derivedKey = crypto.createHash('sha256').update(previewPassword).digest('hex');
      } else {
        throw new Error('Unsupported central D1 password proof scheme: ' + String(challengeData.scheme));
      }
      const loginResponse = await fetch(baseURL + '/api/central/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: previewUsername, challengeId: challengeData.challengeId, derivedKey }),
      });
      const loginData = await loginResponse.json().catch(() => ({}));
      if (loginResponse.status !== 200 || !loginData.token) {
        diagnostics.authenticatedArchive = {
          result: 'FAIL',
          status: loginResponse.status,
          usernameMatchesSeedAdmin: true,
          attemptedCredentialNames: [credentialSource],
          serverError: typeof loginData.error === 'string' ? loginData.error : 'No server error message',
        };
        throw new Error('Preview admin login failed for the single configured credential source: ' + credentialSource + '; serverError=' + (loginData.error || 'unknown'));
      }
      diagnostics.authenticatedArchive = { result: 'LOGIN_PASS', credentialSource };
      assert.ok(loginData.token, 'Preview login must return a session token');
      const archiveHeaders = { authorization: 'Bearer ' + loginData.token };
      let totalShows = 0;
      let totalPages = 0;
      let hasMore = true;
      let totalRecords = 0;
      const loadedNumbers = new Set();
      while (hasMore) {
        const archivePage = totalPages + 1;
        assert.ok(archivePage <= 10, 'Archive pagination exceeded the safety limit');
        const response = await fetch(baseURL + '/api/central/v1/shows?page=' + archivePage + '&limit=500', { headers: archiveHeaders });
        assert.equal(response.status, 200, 'Authenticated preview archive page ' + archivePage + ' must return HTTP 200');
        const payload = await response.json();
        assert.ok(Array.isArray(payload.shows), 'Archive page must contain a shows array');
        assert.equal(Number(payload.pagination?.page), archivePage, 'Archive pagination must report the requested page');
        payload.shows.forEach(show => loadedNumbers.add(Number(show.num)));
        totalRecords += payload.shows.length;
        totalPages = archivePage;
        hasMore = Boolean(payload.pagination?.hasMore);
        if (hasMore) assert.equal(payload.shows.length, 500, 'A page marked as having more records must be full');
      }
      totalShows = loadedNumbers.size;
      assert.ok(totalShows > 0, 'QA archive must contain program records');
      assert.equal(loadedNumbers.size, totalRecords, 'Archive pages must contain unique program records');
      const healthResponse = await fetch(baseURL + '/api/central/v1/health');
      assert.equal(healthResponse.status, 200, 'Connected Main/QA API health must return HTTP 200');
      const health = await healthResponse.json();
      assert.equal(health.status, 'ok', 'Connected Main/QA API must report healthy status');
      assert.equal(totalShows, Number(health.showsCount), 'Preview archive count must match the connected Main/QA API health count');
      await page.evaluate(token => localStorage.setItem('bankresaneh_token', token), loginData.token);
      const uiPageResponses = Array.from({ length: totalPages }, (_, index) =>
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/central/v1/shows' && url.searchParams.get('page') === String(index + 1)
            && url.searchParams.get('limit') === '400';
        }, { timeout: 45_000 })
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByText('در حال بارگذاری...', { exact: true }).waitFor({ state: 'detached', timeout: 30_000 });
      await page.locator('#login-username').waitFor({ state: 'detached', timeout: 10_000 });
      const uiResponses = await Promise.all(uiPageResponses);
      assert.deepEqual(uiResponses.map(response => response.status()), Array(totalPages).fill(200), 'Authenticated UI archive requests must all succeed');
      // Next.js keeps an empty route-announcer element with role=alert mounted permanently.
      // Waiting for every role=alert to detach deadlocks this test before translation.
      await page.getByText('آمار زنده', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
      diagnostics.authenticatedArchive = { result: 'PASS', totalShows, totalPages, uniqueProgramNumbers: loadedNumbers.size, uiPageResponses: uiResponses.map(response => response.status()) };

      // Real authenticated translation request through the deployed Next route.
      const translationResponse = await fetch(baseURL + '/api/central/v1/translate', {
        method: 'POST',
        headers: { ...archiveHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ fields: { summary: 'A new way of living with creativity and culture' } }),
      });
      const translationData = await translationResponse.json().catch(() => ({}));
      diagnostics.translation = {
        result: 'RESPONSE',
        status: translationResponse.status,
        engine: translationData.engine || null,
        serviceError: translationData.serviceError ?? null,
        translatedCount: translationData.translatedCount ?? null,
        warnings: Array.isArray(translationData.warnings) ? translationData.warnings : [],
        summary: typeof translationData.translations?.summary === 'string' ? translationData.translations.summary : null,
      };
      assert.equal(translationResponse.status, 200, 'Authenticated Persian translation route must return HTTP 200');
      assert.ok(typeof translationData.translations?.summary === 'string', 'Translation route must return the requested field');
      assert.notEqual(translationData.translations.summary, 'A new way of living with creativity and culture',
        'Translation route must not silently echo the original English value');
      assert.ok(/[آ-ی]/.test(translationData.translations.summary), 'Translation result must contain Persian characters');
      assert.equal(translationData.serviceError, false, 'Translation route must report a successful provider result');
      diagnostics.translation = { result: 'PASS', engine: translationData.engine, translatedCount: translationData.translatedCount };

      // Exercise the real authenticated smart-assistant route against a known
      // independent source. A successful response must contain all 12 field
      // reviews, and every returned suggestion must have a source URL that
      // the route itself accepted from the supplied research package.
      const assistantSourceUrl = 'https://en.wikipedia.org/wiki/Friends';
      const assistantResponse = await fetch(baseURL + '/api/smart-assistant', {
        method: 'POST',
        headers: { ...archiveHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          current: {
            name: 'Friends',
            descriptionFa: 'مجموعه‌ای تلویزیونی در ژانر کمدی دربارهٔ شش دوست در شهر نیویورک.',
            summary: '',
            category: '',
            source: '',
            country: '',
            style: '',
            layout: '',
            elements: '',
            materials: '',
            colors: '',
            operationalCapacity: '',
          },
          sourceInfo: {
            title: 'Friends',
            research: {
              sources: [{
                type: 'wikipedia',
                title: 'Friends — Wikipedia',
                url: assistantSourceUrl,
                text: 'Friends is an American television sitcom created by David Crane and Marta Kauffman.',
              }],
            },
          },
          sourceUrl: assistantSourceUrl,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      const assistantData = await assistantResponse.json().catch(() => ({}));
      diagnostics.smartAssistant = {
        status: assistantResponse.status,
        provider: assistantData.provider || null,
        model: assistantData.model || null,
        code: assistantData.code || null,
        error: assistantData.error || null,
      };
      assert.equal(assistantResponse.status, 200,
        'Authenticated smart assistant must complete a real model review; response=' + JSON.stringify(diagnostics.smartAssistant));
      assert.equal(assistantData.analysisAvailable, true, 'Smart assistant must identify the result as a real model analysis');
      assert.ok(Array.isArray(assistantData.fieldReviews) && assistantData.fieldReviews.length === 12,
        'Smart assistant must return separate reviews for all 12 fields');
      const reviewedFields = new Set(assistantData.fieldReviews.map(item => item.field));
      assert.equal(reviewedFields.size, 12, 'Smart assistant must return 12 unique field reviews');
      const assistantSuggestions = assistantData.suggestions && typeof assistantData.suggestions === 'object'
        ? assistantData.suggestions : {};
      const assistantEvidence = Array.isArray(assistantData.evidence) ? assistantData.evidence : [];
      for (const field of Object.keys(assistantSuggestions)) {
        assert.ok(assistantEvidence.some(item => item.field === field && item.source === assistantSourceUrl),
          'Smart assistant suggestion for ' + field + ' must cite the exact supplied independent source');
      }
      diagnostics.smartAssistant = {
        result: 'PASS',
        provider: assistantData.provider,
        model: assistantData.model,
        reviewedFields: reviewedFields.size,
        evidenceCount: assistantEvidence.length,
        suggestionCount: Object.keys(assistantSuggestions).length,
      };

      // Verify the actual PDF route chooses the supported browser generator on
      // Cloudflare, then generate the same branded PDF from the live app hook.
      const pdfRouteResponse = await fetch(baseURL + '/api/export-pdf-file', {
        method: 'POST',
        headers: { ...archiveHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          shows: [{ num: 13, name: 'برنامه آزمایشی', category: '۱۳. تاک‌شوی تخصصی و سبک زندگی',
            summary: 'خلاصه آزمایشی', descriptionFa: 'شرح آزمایشی', operationalCapacity: 'ظرفیت بهره‌برداری آزمایشی' }],
          title: 'گزارش آزمایشی بانک رسانه',
          subtitle: 'بررسی جلد و سربرگ',
          organization: 'مانیتورینگ مرکز طرح و برنامه سیما',
          reportText: 'متن آزمایشی گزارش',
        }),
      });
      const pdfRouteData = await pdfRouteResponse.json().catch(() => ({}));
      assert.equal(pdfRouteResponse.status, 503, 'Cloudflare PDF route must select the browser PDF mode');
      assert.equal(pdfRouteData.pdfMode, 'client', 'Cloudflare PDF route must explicitly request client generation');
      const livePdf = await page.evaluate(async () => {
        const toDataUrl = async (assetPath) => {
          const response = await fetch(assetPath, { cache: 'no-store' });
          if (!response.ok) throw new Error('Logo asset failed: ' + assetPath);
          const blob = await response.blob();
          if (!blob.type.toLowerCase().startsWith('image/') || blob.size < 100) throw new Error('Logo asset is not an image: ' + assetPath);
          return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Logo conversion failed'));
            reader.onerror = () => reject(new Error('Logo conversion failed'));
            reader.readAsDataURL(blob);
          });
        };
        const [appLogoDataUrl, organizationLogoDataUrl] = await Promise.all([
          toDataUrl('/banke-rasane-logo.png'),
          toDataUrl('/client-logo.png'),
        ]);
        const generate = window.__bankresanehGeneratePdfReport;
        if (typeof generate !== 'function') throw new Error('The live PDF generator hook is unavailable');
        const blob = await generate({
          shows: [{ num: 13, name: 'برنامه آزمایشی', category: '۱۳. تاک‌شوی تخصصی و سبک زندگی',
            summary: 'خلاصه آزمایشی', descriptionFa: 'شرح آزمایشی', operationalCapacity: 'ظرفیت بهره‌برداری آزمایشی' }],
          title: 'گزارش آزمایشی بانک رسانه',
          subtitle: 'بررسی جلد و سربرگ',
          organization: 'مانیتورینگ مرکز طرح و برنامه سیما',
          reportText: 'متن آزمایشی گزارش',
          appLogoDataUrl,
          organizationLogoDataUrl,
        });
        return { type: blob.type, size: blob.size, magic: new TextDecoder().decode(await blob.slice(0, 4).arrayBuffer()) };
      });
      assert.equal(livePdf.type, 'application/pdf', 'Live client PDF must be an actual PDF blob');
      assert.equal(livePdf.magic, '%PDF', 'Live PDF must have the PDF file signature');
      assert.ok(livePdf.size > 10_000, 'Live PDF must include the branded cover and report pages');
      diagnostics.pdf = { result: 'PASS', type: livePdf.type, size: livePdf.size, routeMode: pdfRouteData.pdfMode };

      // Exercise the same browser canvas composer used by the social publish
      // preview. No post is sent to Bale/Telegram during acceptance.
      const socialCover = await page.evaluate(async () => {
        for (const asset of ['/banke-rasane-logo.png', '/client-logo-white.png', '/social-banner-template.png']) {
          const response = await fetch(asset, { cache: 'no-store' });
          const blob = await response.blob();
          if (!response.ok || !blob.type.toLowerCase().startsWith('image/') || blob.size < 100) {
            throw new Error('Required social-cover asset is missing or not an image: ' + asset);
          }
        }
        const sample = document.createElement('canvas');
        sample.width = 1920;
        sample.height = 1080;
        const context = sample.getContext('2d');
        if (!context) throw new Error('Cannot create social-cover test artwork');
        // Use deterministic photographic-like texture: a flat solid test canvas
        // JPEG-compresses below 50 KB even when the frame and both logos render
        // correctly, which made the old byte-size assertion a false failure.
        const artwork = context.createImageData(sample.width, sample.height);
        let noise = 0x6d2b79f5;
        for (let i = 0; i < artwork.data.length; i += 4) {
          noise = Math.imul(noise ^ (noise >>> 15), noise | 1);
          noise ^= noise + Math.imul(noise ^ (noise >>> 7), noise | 61);
          const variation = ((noise ^ (noise >>> 14)) & 31) - 15;
          artwork.data[i] = Math.max(0, Math.min(255, 20 + variation));
          artwork.data[i + 1] = Math.max(0, Math.min(255, 100 + variation));
          artwork.data[i + 2] = Math.max(0, Math.min(255, 200 + variation));
          artwork.data[i + 3] = 255;
        }
        context.putImageData(artwork, 0, 0);
        // Keep the two assertion sample points on the known artwork colour.
        context.fillStyle = '#1464c8';
        context.fillRect(1224, 715, 10, 10);
        context.fillRect(195, 995, 10, 10);
        const compose = window.__bankresanehComposeSocialCover;
        if (typeof compose !== 'function') throw new Error('The live social-cover composer is unavailable');
        const coverDataUrl = sample.toDataURL('image/png');
        const dataUrl = await compose({ coverDataUrl, organizationLogoUrl: '/client-logo-white.png' });
        const withIgnoredTitleDataUrl = await compose({
          coverDataUrl,
          organizationLogoUrl: '/client-logo-white.png',
          programName: 'این عنوان نباید روی عکس واقعی درج شود',
        });
        const image = new Image();
        image.src = dataUrl;
        await image.decode();
        const check = document.createElement('canvas');
        check.width = 1920;
        check.height = 1080;
        const checkContext = check.getContext('2d', { willReadFrequently: true });
        if (!checkContext) throw new Error('Cannot inspect the rendered social cover');
        checkContext.drawImage(image, 0, 0);
        const frame = checkContext.getImageData(530, 570, 1390, 420).data;
        let goldPixels = 0;
        for (let i = 0; i < frame.length; i += 4) {
          const red = frame[i], green = frame[i + 1], blue = frame[i + 2];
          if (red > green * 1.05 && green > blue * 1.1 && red > 100) goldPixels += 1;
        }
        const center = [...checkContext.getImageData(1229, 720, 1, 1).data].slice(0, 3);
        const lowerLeft = [...checkContext.getImageData(200, 1000, 1, 1).data].slice(0, 3);
        return { dataUrl, withIgnoredTitleDataUrl, goldPixels, center, lowerLeft };
      });
      assert.match(socialCover.dataUrl, /^data:image\/jpeg;base64,/i, 'Live social preview must produce a JPEG cover');
      assert.equal(socialCover.dataUrl, socialCover.withIgnoredTitleDataUrl,
        'Programme name must never be composited onto a real programme photograph');
      const socialBytes = Buffer.from(socialCover.dataUrl.split(',')[1], 'base64');
      assert.equal(socialBytes[0], 0xff, 'Live social cover must start with JPEG SOI');
      assert.equal(socialBytes[1], 0xd8, 'Live social cover must start with JPEG SOI');
      assert.ok(socialBytes.length > 50_000, 'Live social cover must include artwork, floating frame and logos');
      assert.ok(socialCover.goldPixels > 100, 'Live social cover must visibly retain the approved metallic-gold frame');
      assert.ok(Math.abs(socialCover.center[0] - 20) < 20 && Math.abs(socialCover.center[1] - 100) < 20 && Math.abs(socialCover.center[2] - 200) < 20,
        'Live social cover must keep the central programme photograph unobstructed without the old banner');
      assert.ok(Math.abs(socialCover.lowerLeft[0] - 20) < 24 && Math.abs(socialCover.lowerLeft[1] - 100) < 24 && Math.abs(socialCover.lowerLeft[2] - 200) < 24,
        'Live social cover must not darken the lower programme photograph with a footer band');
      diagnostics.socialCover = { result: 'PASS', bytes: socialBytes.length, goldPixels: socialCover.goldPixels, realPublishAttempted: false };

      // Regression: a programme with no image or video must still receive a
      // branded fallback cover with the gold frame and both official logos.
      const fallbackCover = await page.evaluate(async () => {
        const compose = window.__bankresanehComposeSocialCover;
        if (typeof compose !== 'function') throw new Error('The live social-cover composer is unavailable');
        const dataUrl = await compose({ organizationLogoUrl: '/client-logo-white.png', programName: 'برنامه آزمایشی بدون عکس' });
        const alternateTitleDataUrl = await compose({ organizationLogoUrl: '/client-logo-white.png', programName: 'عنوان جایگزین برای آزمون' });
        const image = new Image();
        image.src = dataUrl;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 1920;
        canvas.height = 1080;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('Cannot inspect fallback social cover');
        ctx.drawImage(image, 0, 0);
        const border = [...ctx.getImageData(13, 540, 1, 1).data].slice(0, 3);
        const interior = [...ctx.getImageData(960, 540, 1, 1).data].slice(0, 3);
        return { dataUrl, alternateTitleDataUrl, border, interior };
      });
      assert.match(fallbackCover.dataUrl, /^data:image\/jpeg;base64,/i, 'Missing artwork must still produce a JPEG social cover');
      assert.ok(fallbackCover.dataUrl.length > 10_000, 'Fallback cover must include the branded artwork and logos');
      assert.notEqual(fallbackCover.dataUrl, fallbackCover.alternateTitleDataUrl,
        'Image-less fallback cover must visibly include the supplied programme name');
      assert.ok(fallbackCover.border[0] > fallbackCover.border[1] && fallbackCover.border[1] > fallbackCover.border[2],
        'Fallback cover must retain the metallic-gold frame');
      assert.ok(fallbackCover.interior[1] > fallbackCover.interior[0],
        'Fallback cover must use the branded emerald background when programme artwork is absent');
      diagnostics.socialCoverFallback = { result: 'PASS', bytes: Buffer.from(fallbackCover.dataUrl.split(',')[1], 'base64').length, realPublishAttempted: false };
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
    if (browser) await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
