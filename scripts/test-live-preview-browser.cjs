/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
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
      let totalShows = 0;
      let totalPages = 1;
      const loadedNumbers = new Set();
      let imageCandidate = null;
      let pdfCandidate = null;
      let linkCandidate = null;
      for (let archivePage = 1; archivePage <= totalPages; archivePage += 1) {
        const response = await fetch(baseURL + '/api/shows?page=' + archivePage + '&limit=500', { headers: archiveHeaders });
        assert.equal(response.status, 200, 'Authenticated preview archive page ' + archivePage + ' must return HTTP 200');
        const payload = await response.json();
        assert.ok(Array.isArray(payload.shows), 'Archive page must contain a shows array');
        if (!pdfCandidate && payload.shows.length) pdfCandidate = payload.shows[0];
        if (!linkCandidate) linkCandidate = payload.shows.find(show => show.youtube || show.imdb || show.wikipedia) || null;
        payload.shows.forEach(show => {
          loadedNumbers.add(Number(show.num));
          const isRenderableArtwork = value => typeof value === 'string' && (/^https?:\/\//i.test(value) || /^data:image\//i.test(value) || /^\/program-images\/[a-zA-Z0-9._/-]+\.(?:png|jpe?g|webp|gif)$/i.test(value));
          const dedicatedArtwork = Array.isArray(show.programImages) ? show.programImages.find(isRenderableArtwork) : undefined;
          const legacyArtwork = show.decorIncluded !== true && Array.isArray(show.images) ? show.images.find(isRenderableArtwork) : undefined;
          const hasStoredArtwork = show.hasImage === true || (show.hasImage === undefined && Boolean(show.imageSource));
          if (!imageCandidate && hasStoredArtwork) {
            imageCandidate = { num: Number(show.num), name: String(show.name || ''), source: 'database', imageUrl: '/api/image/' + Number(show.num) };
          } else if (!imageCandidate && dedicatedArtwork) {
            imageCandidate = { num: Number(show.num), name: String(show.name || ''), source: 'programImages', imageUrl: dedicatedArtwork };
          } else if (!imageCandidate && legacyArtwork) {
            imageCandidate = { num: Number(show.num), name: String(show.name || ''), source: 'legacy-images', imageUrl: legacyArtwork };
          }
        });
        totalShows = Number(payload.pagination?.total);
        totalPages = Number(payload.pagination?.totalPages) || 1;
        assert.ok(archivePage <= 10, 'Archive pagination exceeded the safety limit');
      }
      assert.equal(loadedNumbers.size, totalShows, 'Archive pages must contain unique program records');
      assert.equal(totalShows, Number(process.env.PREVIEW_EXPECTED_SHOWS || 1302), 'Preview archive must contain the expected number of programs');

      // Generate a real PDF through the deployed Next route using the live
      // authenticated session; verify both HTTP headers and the PDF signature.
      assert.ok(pdfCandidate, 'A real archive record is required for PDF acceptance');
      const pdfResponse = await fetch(baseURL + '/api/export-pdf-file', {
        method: 'POST',
        headers: { ...archiveHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'گزارش آزمایشی بانک رسانه',
          subtitle: 'آزمون خروجی واقعی',
          organization: 'مانیتورینگ مرکز طرح و برنامه سیما',
          shows: [{
            num: pdfCandidate.num,
            name: pdfCandidate.name,
            category: pdfCandidate.category,
            summary: pdfCandidate.summary,
            descriptionFa: pdfCandidate.descriptionFa,
            imdb: pdfCandidate.imdb,
            wikipedia: pdfCandidate.wikipedia,
          }],
        }),
      });
      assert.equal(pdfResponse.status, 200, 'Live PDF export route must return HTTP 200');
      assert.match(pdfResponse.headers.get('content-type') || '', /application\/pdf/i, 'Live PDF export must return a PDF content type');
      const pdfBytes = new Uint8Array(await pdfResponse.arrayBuffer());
      assert.ok(pdfBytes.length > 1000, 'Generated PDF must contain a non-empty report');
      assert.equal(new TextDecoder().decode(pdfBytes.slice(0, 4)), '%PDF', 'Generated report must have a valid PDF file signature');
      diagnostics.pdfExport = { result: 'PASS', bytes: pdfBytes.length, contentType: pdfResponse.headers.get('content-type') };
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

      // Verify an actual seeded program artwork on the real archive card, not
      // merely that image URLs exist in API payloads. This catches broken
      // /api/image fallbacks and images that never finish decoding in-browser.
      assert.ok(imageCandidate && imageCandidate.name, 'The authenticated archive must expose at least one program with artwork to verify');
      await page.getByRole('button', { name: 'برنامه‌ها', exact: true }).click();
      const imageSearch = page.getByTestId('archive-search-input');
      await imageSearch.waitFor({ state: 'visible', timeout: 20_000 });
      await imageSearch.fill(imageCandidate.name);
      diagnostics.programCardImage = { result: 'PENDING', programNum: imageCandidate.num, programName: imageCandidate.name, source: imageCandidate.source, expectedImageUrl: imageCandidate.imageUrl };
      // Prefer the stable data attribute when present. Some deployed React
      // render paths omit custom attributes, so fall back only when the API
      // candidate's title identifies exactly one visible card.
      const cardMatch = { num: String(imageCandidate.num), name: imageCandidate.name };
      await page.waitForFunction(({ num, name }) => {
        const cards = [...document.querySelectorAll('.premium-show-card')];
        const byNumber = cards.find(card => card.getAttribute('data-show-num') === num);
        const byUniqueName = cards.filter(card => card.querySelector('img')?.alt === name);
        const card = byNumber || (byUniqueName.length === 1 ? byUniqueName[0] : null);
        const img = card?.querySelector('img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      }, cardMatch, { timeout: 30_000 });
      const decodedCardImage = await page.locator('.premium-show-card').evaluateAll((cards, candidate) => {
        const byNumber = cards.find(card => card.getAttribute('data-show-num') === candidate.num);
        const byUniqueName = cards.filter(card => card.querySelector('img')?.alt === candidate.name);
        const card = byNumber || (byUniqueName.length === 1 ? byUniqueName[0] : null);
        const img = card?.querySelector('img');
        return img instanceof HTMLImageElement
          ? { num: card.getAttribute('data-show-num'), name: img.alt, naturalWidth: img.naturalWidth, src: img.currentSrc || img.src }
          : null;
      }, cardMatch);
      assert.ok(decodedCardImage, 'The selected archive record must display its own decoded programme image');
      const decodedUrl = new URL(decodedCardImage.src);
      if (imageCandidate.source === 'database') {
        assert.equal(decodedUrl.pathname, '/api/image/' + imageCandidate.num, 'Card must load the stored database image for the selected programme');
      } else {
        assert.equal(decodedCardImage.src, new URL(imageCandidate.imageUrl, baseURL).href, 'Card must load the selected programme artwork URL');
      }
      diagnostics.programCardImage = { result: 'PASS', programNum: imageCandidate.num, programName: decodedCardImage.name, naturalWidth: decodedCardImage.naturalWidth, src: decodedCardImage.src };

      // Verify that stored source links are rendered as real, safe external
      // anchors in the program detail view (without relying on third-party
      // sites' bot protection or uptime).
      assert.ok(linkCandidate, 'Archive must include at least one program with a source link');
      await imageSearch.fill(linkCandidate.name);
      const linkCard = page.locator('.premium-show-card').first();
      await linkCard.waitFor({ state: 'visible', timeout: 20_000 });
      await linkCard.click();
      const linkChecks = [];
      for (const [field, label, hostPattern] of [
        ['youtube', 'تماشا در یوتیوب', /(^|\\.)youtube\\.com$|(^|\\.)youtu\\.be$/i],
        ['imdb', 'صفحهٔ IMDb', /(^|\\.)imdb\\.com$/i],
        ['wikipedia', 'ویکی‌پدیا', /(^|\\.)wikipedia\\.org$/i],
      ]) {
        const value = linkCandidate[field];
        if (!value) continue;
        const parsed = new URL(value);
        assert.equal(parsed.protocol, 'https:', field + ' link must use HTTPS');
        assert.match(parsed.hostname, hostPattern, field + ' link must point to the expected provider');
        const anchor = page.locator('a').filter({ hasText: label }).first();
        await anchor.waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await anchor.getAttribute('href'), value, field + ' detail link must preserve the stored URL');
        assert.equal(await anchor.getAttribute('target'), '_blank', field + ' link must open separately');
        assert.match(await anchor.getAttribute('rel') || '', /noopener/, field + ' link must be protected from opener access');
        linkChecks.push({ field, href: value, target: '_blank' });
      }
      assert.ok(linkChecks.length > 0, 'At least one populated program source link must be verified');
      diagnostics.programLinks = { result: 'PASS', links: linkChecks };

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
    if (browser) await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
