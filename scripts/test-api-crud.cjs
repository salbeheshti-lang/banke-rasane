/* eslint @typescript-eslint/no-require-imports: off */
const { spawn } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const apiEntry = path.join(root, 'mini-services', 'api-service', 'index.js');
const tempDir = mkdtempSync(path.join(tmpdir(), 'bankresaneh-api-crud-'));
const dbPath = path.join(tempDir, 'test.sqlite');
const seedPath = path.join(tempDir, 'empty-seed.json');
writeFileSync(seedPath, '[]', 'utf8');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.env.BUN_BINARY || 'bun', ['run', apiEntry], {
    cwd: path.dirname(apiEntry),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      BANKRESANEH_HOST: '127.0.0.1',
      BANKRESANEH_SEED_PATH: seedPath,
      BANKRESANEH_STORAGE_ROOT: path.join(tempDir, 'media-storage'),
      DB_PATH: dbPath,
    },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });

  const request = async (route, options = {}) => {
    const response = await fetch(base + route, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}),
        ...options.headers,
      },
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
    return { status: response.status, data };
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
    console.log('PASS ' + message);
  };

  try {
    let ready = false;
    let lastError = '';
    for (let attempt = 0; attempt < 90; attempt++) {
      if (child.exitCode !== null) throw new Error('API exited early: ' + output);
      try {
        const response = await request('/api/health');
        if (response.status === 200 && response.data.status === 'ok') { ready = true; break; }
        lastError = 'HTTP ' + response.status;
      } catch (error) { lastError = error.message; }
      await sleep(500);
    }
    assert(ready, 'isolated API starts with a fresh SQLite database');
    const health = await request('/api/health');
    assert(health.data.mediaStorage?.ready === true
      && health.data.mediaStorage.limitBytes === 100 * 1024 * 1024 * 1024,
      'health check reports the writable media store and exact 100 GiB quota');

    const login = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert(login.status === 200 && !!login.data.token, 'default test admin can authenticate');
    assert(login.data.user?.mustChangePassword === false, 'default admin session has no forced password-change flag');
    const token = login.data.token;

    // Exercise the new local media path independently of the archive BLOB fallback.
    const mediaForm = new FormData();
    mediaForm.set('category', 'images');
    mediaForm.set('file', new Blob([Buffer.from('test-image-bytes')], { type: 'image/jpeg' }), 'test.jpg');
    const mediaUploadResponse = await fetch(base + '/api/media/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: mediaForm,
    });
    const mediaUpload = await mediaUploadResponse.json().catch(() => ({}));
    assert(mediaUploadResponse.status === 201 && /^\/api\/media\//.test(mediaUpload.url || ''),
      'authenticated media upload stores image under stable media ID');
    const mediaDownloadResponse = await fetch(base + mediaUpload.url, { headers: { Authorization: 'Bearer ' + token } });
    const mediaDownload = Buffer.from(await mediaDownloadResponse.arrayBuffer());
    assert(mediaDownloadResponse.status === 200 && mediaDownload.toString() === 'test-image-bytes',
      'media ID downloads the exact stored bytes');
    const mediaRangeResponse = await fetch(base + mediaUpload.url, {
      headers: { Authorization: 'Bearer ' + token, Range: 'bytes=0-4' },
    });
    const mediaRange = Buffer.from(await mediaRangeResponse.arrayBuffer());
    assert(mediaRangeResponse.status === 206 && mediaRange.toString() === 'test-'
      && mediaRangeResponse.headers.get('content-range') === 'bytes 0-4/16',
      'media endpoint supports byte ranges for video seeking');
    const mediaStats = await request('/api/media/storage', { token });
    assert(mediaStats.status === 200 && mediaStats.data.usedBytes >= mediaDownload.length,
      'manager can inspect current media quota usage');
    const mediaManifest = await request('/api/media/manifest', { token });
    assert(mediaManifest.status === 200 && mediaManifest.data.entries.some(entry => entry.id === mediaUpload.id && entry.sha256 === mediaUpload.sha256),
      'manager migration manifest includes stable ID and SHA-256');
    const mediaDeleteResponse = await fetch(base + mediaUpload.url, {
      method: 'DELETE', headers: { Authorization: 'Bearer ' + token },
    });
    assert(mediaDeleteResponse.status === 200, 'manager can delete a stored media object');

    const uploadPng = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 24, g: 112, b: 168 } },
    }).png().toBuffer();
    const imageForm = new FormData();
    imageForm.set('file', new Blob([uploadPng], { type: 'image/png' }), 'poster.png');
    const importedImageResponse = await fetch(base + '/api/import-image', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: imageForm,
    });
    const importedImage = await importedImageResponse.json().catch(() => ({}));
    assert(importedImageResponse.status === 200 && /^data:image\/webp;base64,/.test(importedImage.dataUrl || '')
      && /^\/api\/media\//.test(importedImage.mediaUrl || ''),
      'image upload is optimized to WebP and persisted under the media quota');

    const backupResult = await request('/api/media/backup-database', { method: 'POST', token });
    assert(backupResult.status === 201 && /^\/api\/media\//.test(backupResult.data.url || ''),
      'manager can create a consistent SQLite backup in the backups category');
    const backupResponse = await fetch(base + backupResult.data.url, { headers: { Authorization: 'Bearer ' + token } });
    const backupBytes = Buffer.from(await backupResponse.arrayBuffer());
    assert(backupResponse.status === 200 && backupBytes.subarray(0, 15).toString('ascii') === 'SQLite format 3',
      'database backup downloads as a valid SQLite file');

    const immediateArchive = await request('/api/shows', { token });
    assert(immediateArchive.status === 200, 'admin archive permissions are available immediately after login');

    const suggestion = await request('/api/suggestions', {
      method: 'POST', token,
      body: JSON.stringify({ category: 'گزارش مشکل', message: 'آزمون ثبت پیام برای مدیر از حساب کاربر' }),
    });
    assert(suggestion.status === 200 && suggestion.data.success && suggestion.data.id > 0,
      'authenticated user can submit a suggestion to the administrator');
    const suggestionInbox = await request('/api/suggestions?limit=10', { token });
    const inboxItem = suggestionInbox.data.suggestions?.find(item => item.id === suggestion.data.id);
    assert(suggestionInbox.status === 200 && inboxItem?.message === 'آزمون ثبت پیام برای مدیر از حساب کاربر',
      'administrator can read the submitted suggestion in the inbox');
    const suggestionUpdated = await request('/api/suggestions?id=' + suggestion.data.id, {
      method: 'PUT', token,
      body: JSON.stringify({ status: 'reviewing', adminNote: 'در حال بررسی' }),
    });
    assert(suggestionUpdated.status === 200, 'administrator can update suggestion status and private note');
    const suggestionReloaded = await request('/api/suggestions?limit=10', { token });
    const reloadedItem = suggestionReloaded.data.suggestions?.find(item => item.id === suggestion.data.id);
    assert(reloadedItem?.status === 'reviewing' && reloadedItem?.adminNote === 'در حال بررسی',
      'suggestion status and administrator note persist after reload');

    const num = 900001;
    const original = {
      num,
      name: 'BankResaneh CRUD Integration Fixture',
      format: 'Studio-based talk show',
      category: 'سفر جاده‌ای',
      imdb: 'https://www.imdb.com/title/tt9876543/',
      wikipedia: '',
      videos: [],
      images: ['data:image/webp;base64,dGVzdA=='],
      programLogo: 'data:image/webp;base64,dGVzdA==',
      tags: [],
      topicTags: ['تاریخی', 'سیاسی'],
      purposeTags: ['آموزشی'],
      featureTags: ['پخش زنده', 'رصد عمیق'],
      decorIncluded: false,
    };
    const created = await request('/api/shows', {
      method: 'POST', token, body: JSON.stringify(original),
    });
    assert(created.status === 200 && created.data.num === num, 'new fixture show is created');
    assert(created.data.programLogo === 'data:image/webp;base64,dGVzdA==', 'program logo is persisted and returned by show CRUD');
    assert(created.data.format === 'Studio-based talk show', 'programme format from Wikipedia is persisted and returned by show CRUD');
    assert(JSON.stringify(created.data.topicTags) === JSON.stringify(['تاریخی', 'سیاسی']), 'topic tags are persisted and returned by show CRUD');
    assert(JSON.stringify(created.data.purposeTags) === JSON.stringify(['آموزشی']), 'purpose tags are persisted and returned by show CRUD');
    assert(JSON.stringify(created.data.featureTags) === JSON.stringify(['پخش زنده', 'رصد عمیق']), 'feature tags are persisted and returned by show CRUD');
    const typedMetadataSave = await request(`/api/shows/${num}`, { method: 'PUT', token, body: JSON.stringify({ topicTags: ['سفر'], purposeTags: ['آگاهی‌بخشی'], featureTags: ['مناسبتی'] }) });
    assert(typedMetadataSave.status === 200 && typedMetadataSave.data.topicTags?.[0] === 'سفر' && typedMetadataSave.data.purposeTags?.[0] === 'آگاهی‌بخشی' && typedMetadataSave.data.featureTags?.[0] === 'مناسبتی', 'typed metadata can be edited and returned by show CRUD');
    const typedMetadataReload = await request('/api/shows/search?q=BankResaneh%20CRUD%20Integration%20Fixture', { token });
    assert(typedMetadataReload.status === 200 && typedMetadataReload.data.shows?.[0]?.topicTags?.[0] === 'سفر' && typedMetadataReload.data.shows?.[0]?.purposeTags?.[0] === 'آگاهی‌بخشی' && typedMetadataReload.data.shows?.[0]?.featureTags?.[0] === 'مناسبتی', 'typed metadata persists and is returned by archive search');
    const capacitySave = await request(`/api/shows/${num}`, { method: 'PUT', token, body: JSON.stringify({ operationalCapacity: 'ظرفیت نمونه برای آزمون' }) });
    assert(capacitySave.status === 200 && capacitySave.data.operationalCapacity === 'ظرفیت نمونه برای آزمون', 'operational capacity can be saved on a show');
    const capacityReload = await request('/api/shows/search?q=BankResaneh%20CRUD%20Integration%20Fixture', { token });
    assert(capacityReload.status === 200 && capacityReload.data.shows?.[0]?.operationalCapacity === 'ظرفیت نمونه برای آزمون', 'operational capacity persists and is returned by archive search');
    const rejectedEditor = await request('/api/users', { method: 'POST', token, body: JSON.stringify({ username: 'capacity_editor', password: 'EditorCap!2026', role: 'editor', name: 'Legacy Editor', phone: '09120000001' }) });
    assert(rejectedEditor.status === 400, 'editor is not an assignable role');
    const capacityViewerCreated = await request('/api/users', { method: 'POST', token, body: JSON.stringify({ username: 'capacity_viewer', password: 'ViewerCap!2026', role: 'viewer', name: 'Capacity Viewer', phone: '09120000001' }) });
    assert(capacityViewerCreated.status === 200 && capacityViewerCreated.data.role === 'viewer', 'admin can create a read-only viewer');
    const capacityViewerLogin = await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'capacity_viewer', password: 'ViewerCap!2026' }) });
    assert(capacityViewerLogin.status === 200 && !!capacityViewerLogin.data.token, 'viewer can authenticate without a forced password-change step');
    const capacityViewerToken = capacityViewerLogin.data.token;
    const capacityViewerArchive = await request('/api/shows', { token: capacityViewerToken });
    assert(capacityViewerArchive.status === 200, 'viewer can read the archive immediately after login');
    const clearViewerPermissions = await request('/api/users?id=' + capacityViewerCreated.data.id, {
      method: 'PUT', token, body: JSON.stringify({ permissions: [] }),
    });
    assert(clearViewerPermissions.status === 200, 'admin can update the viewer permission record for legacy-state regression coverage');
    const capacityViewerIdentity = await request('/api/auth/me', { token: capacityViewerToken });
    assert(capacityViewerIdentity.status === 200 && capacityViewerIdentity.data.permissions?.includes('export_reports'),
      'viewer retains mandatory read-only report export even when a legacy permission record is empty');
    const capacityViewerReport = await request('/api/analytics/report?days=7', { token: capacityViewerToken });
    assert(capacityViewerReport.status === 200 && capacityViewerReport.data.totals,
      'viewer can receive the read-only analytics report without an export permission error');
    const capacityViewerCapacityEdit = await request(`/api/shows/${num}`, { method: 'PUT', token: capacityViewerToken, body: JSON.stringify({ operationalCapacity: 'تغییر غیرمجاز توسط کاربر مشاهده‌گر' }) });
    assert(capacityViewerCapacityEdit.status === 403, 'viewer cannot change operational capacity');

    const sameRecordUpdate = await request('/api/shows/' + num, {
      method: 'PUT', token,
      body: JSON.stringify({ name: original.name, imdb: original.imdb, summary: 'Edited without changing identity' }),
    });
    assert(sameRecordUpdate.status === 200 && sameRecordUpdate.data.num === num,
      'editing the same record with unchanged name and IMDb does not self-trigger duplicate detection');

    const decorTrue = await request('/api/shows/' + num, {
      method: 'PUT', token, body: JSON.stringify({ decorIncluded: true }),
    });
    assert(decorTrue.status === 200 && decorTrue.data.decorIncluded === true,
      'decorIncluded=true is saved and returned by the update endpoint');

    const omittedDecor = await request('/api/shows/' + num, {
      method: 'PUT', token, body: JSON.stringify({ summary: 'Edit that omits decorIncluded' }),
    });
    assert(omittedDecor.status === 200 && omittedDecor.data.decorIncluded === true,
      'omitting decorIncluded during an edit preserves its existing true value');

    const decorFalse = await request('/api/shows/' + num, {
      method: 'PUT', token, body: JSON.stringify({ decorIncluded: false }),
    });
    assert(decorFalse.status === 200 && decorFalse.data.decorIncluded === false,
      'decorIncluded=false is saved distinctly from an omitted value');

    const duplicate = await request('/api/shows', {
      method: 'POST', token,
      body: JSON.stringify({
        name: 'Different title but same IMDb fixture',
        imdb: original.imdb,
        category: 'کمدی',
        videos: [], images: [], tags: [],
      }),
    });
    assert(duplicate.status === 409 && duplicate.data.duplicate?.num === num,
      'creating a genuinely duplicate IMDb record is rejected with HTTP 409');
    assert(String(duplicate.data.error || '').includes('سفرنامه و ماجراجویی'),
      'duplicate error reports the canonical travel genre instead of the legacy alias');

    const sameNameDuplicate = await request('/api/shows', {
      method: 'POST', token,
      body: JSON.stringify({
        name: original.name,
        imdb: 'https://www.imdb.com/title/tt9876544/',
        category: 'مستند',
        videos: [], images: [], tags: [],
      }),
    });
    assert(sameNameDuplicate.status === 409,
      'creating a genuinely duplicate normalized title is rejected');

    const search = await request('/api/shows/search?q=BankResaneh%20CRUD%20Integration%20Fixture&limit=10', { token });
    const found = Array.isArray(search.data.shows)
      ? search.data.shows.find(show => show.num === num)
      : null;
    assert(search.status === 200 && !!found && found.decorIncluded === false,
      'persisted decor value is returned by a fresh authenticated search/read');

    // Shared genre attachments must be visible to every authenticated account/device.
    const genreForm = new FormData();
    genreForm.append('file', new Blob(['shared genre attachment'], { type: 'application/pdf' }), 'decor-reference.pdf');
    const genreUploadResponse = await fetch(base + '/api/genres/decor/file', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: genreForm,
    });
    const genreUpload = await genreUploadResponse.json().catch(() => ({}));
    assert(genreUploadResponse.status === 200 && genreUpload.success,
      'admin can upload a shared PDF attachment for a genre');

    const missingPhoneUser = await request('/api/users', {
      method: 'POST', token,
      body: JSON.stringify({ username: 'missing_phone_user', password: 'MissingPhone!2026', role: 'viewer', name: 'Missing Phone User' }),
    });
    assert(missingPhoneUser.status === 400,
      'API rejects user creation when the required phone number is missing');

    const viewerCreated = await request('/api/users', {
      method: 'POST', token,
      body: JSON.stringify({ username: 'genre_file_viewer', password: 'ViewerFile!2026', role: 'viewer', name: 'Genre File Viewer', phone: '09120000002', jobTitle: 'پژوهشگر', deputy: 'مرکز طرح و برنامه' }),
    });
    assert(viewerCreated.status === 200, 'admin can create a viewer for shared attachment access tests');
    const viewerLogin = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'genre_file_viewer', password: 'ViewerFile!2026' }),
    });
    assert(viewerLogin.status === 200 && !!viewerLogin.data.token, 'viewer can authenticate to read shared genre attachments');
    const viewerToken = viewerLogin.data.token;
    const viewerSuggestion = await request('/api/suggestions', {
      method: 'POST', token: viewerToken,
      body: JSON.stringify({ category: 'پیشنهاد', message: 'پیشنهاد ثبت‌شده از حساب بیننده برای مدیر' }),
    });
    assert(viewerSuggestion.status === 200 && viewerSuggestion.data.success,
      'viewer role can submit a suggestion to the administrator');
    const viewerInbox = await request('/api/suggestions', { token: viewerToken });
    assert(viewerInbox.status === 403, 'viewer cannot read the administrator suggestion inbox');
    const viewerUpdate = await request('/api/suggestions?id=' + viewerSuggestion.data.id, {
      method: 'PUT', token: viewerToken, body: JSON.stringify({ status: 'resolved' }),
    });
    assert(viewerUpdate.status === 403, 'viewer cannot modify suggestion status or administrator notes');

    const genreInfo = await request('/api/genres/decor/file', { token: viewerToken });
    assert(genreInfo.status === 200 && genreInfo.data.name === 'decor-reference.pdf',
      'a different user can see the uploaded genre attachment metadata');
    const genreDownload = await fetch(base + '/api/genres/decor/file?download=1', {
      headers: { Authorization: 'Bearer ' + viewerToken },
    });
    assert(genreDownload.status === 200 && (await genreDownload.text()) === 'shared genre attachment',
      'a different user can download the exact shared genre attachment bytes');

    const viewerForm = new FormData();
    viewerForm.append('file', new Blob(['forbidden'], { type: 'application/pdf' }), 'viewer.pdf');
    const viewerUpload = await fetch(base + '/api/genres/decor/file', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + viewerToken },
      body: viewerForm,
    });
    assert(viewerUpload.status === 403, 'viewer cannot replace a shared genre attachment');
    const viewerDelete = await request('/api/genres/decor/file', { method: 'DELETE', token: viewerToken });
    assert(viewerDelete.status === 403, 'viewer cannot delete a shared genre attachment');

    const genreDelete = await request('/api/genres/decor/file', { method: 'DELETE', token });
    assert(genreDelete.status === 200, 'admin can delete a shared genre attachment');
    const genreMissing = await request('/api/genres/decor/file', { token: viewerToken });
    assert(genreMissing.status === 404, 'deleted genre attachment is no longer available to other users');

    // Profile, custom genres, activity, analytics, permissions, and session logout.
    const viewerImageFetch = await request('/api/fetch-image', {
      method: 'POST', token: viewerToken,
      body: JSON.stringify({ num: 900001, name: 'Permission probe' }),
    });
    assert(viewerImageFetch.status === 403, 'viewer cannot invoke the privileged image-fetch endpoint');
    const invalidImageFetch = await request('/api/fetch-image', {
      method: 'POST', token,
      body: JSON.stringify({ num: 0, name: 'Invalid fixture' }),
    });
    assert(invalidImageFetch.status === 400, 'image-fetch endpoint rejects invalid show identifiers before external lookup');
    // The fixture show carries an inline gallery image (a data: URL). The
    // card-image BLOB sync persists it on create/update (programme artwork
    // first, then the decor gallery) so /api/image/<num> serves it to program
    // cards and the PDF exporter — that is exactly the behavior that makes
    // freshly uploaded/imported images visible.
    const storedImageResponse = await fetch(base + '/api/image/900001');
    const storedImageBytes = new Uint8Array(await storedImageResponse.arrayBuffer());
    assert(storedImageResponse.status === 200
      && (storedImageResponse.headers.get('content-type') || '').startsWith('image/webp')
      && Buffer.from(storedImageBytes).toString('utf8') === 'test',
      'uploaded programme image is persisted as a binary card thumbnail and served by the stored-image endpoint');
    // A show with NO image anywhere must still return not-found.
    const noImageShow = await request('/api/shows', {
      method: 'POST', token,
      body: JSON.stringify({ num: 900003, name: 'No Image Fixture', category: 'سفر جاده‌ای', videos: [], images: [], tags: [], decorIncluded: false }),
    });
    assert(noImageShow.status === 200, 'no-image fixture show is created');
    const missingStoredImage = await request('/api/image/900003');
    assert(missingStoredImage.status === 404, 'stored-image endpoint returns not-found when no binary image is attached');
    const noImageCleanup = await request('/api/shows?num=900003', { method: 'DELETE', token });
    assert(noImageCleanup.status === 200, 'no-image fixture show is cleaned up');

    const profileBefore = await request('/api/profile', { token });
    assert(profileBefore.status === 200, 'authenticated user can read their own profile');
    const profileUpdated = await request('/api/profile', {
      method: 'PUT', token,
      body: JSON.stringify({ username: 'crud_admin_renamed', name: 'CRUD Integration Admin', jobTitle: 'QA', deputy: 'Test Unit', phone: '000-TEST' }),
    });
    assert(profileUpdated.status === 200 && profileUpdated.data.name === 'CRUD Integration Admin' && profileUpdated.data.username === 'crud_admin_renamed',
      'user can update their own profile fields and username');
    const duplicateUsernameUpdate = await request('/api/profile', {
      method: 'PUT', token, body: JSON.stringify({ username: 'genre_file_viewer' }),
    });
    assert(duplicateUsernameUpdate.status === 409, 'profile username update rejects a username already owned by another account');
    const profileReadBack = await request('/api/profile', { token });
    assert(profileReadBack.data.jobTitle === 'QA' && profileReadBack.data.phone === '000-TEST' && profileReadBack.data.username === 'crud_admin_renamed',
      'profile changes persist across authenticated reads');

    const limitedAdminCreated = await request('/api/users', {
      method: 'POST', token,
      body: JSON.stringify({ username: 'phone_limited_admin', password: 'PhoneAdmin!2026', role: 'admin', name: 'Phone Limited Admin', phone: '09120000003' }),
    });
    assert(limitedAdminCreated.status === 200, 'super admin can create a regular admin for phone-visibility tests');
    const limitedAdminLogin = await request('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username: 'phone_limited_admin', password: 'PhoneAdmin!2026' }),
    });
    assert(limitedAdminLogin.status === 200 && !!limitedAdminLogin.data.token, 'regular admin can authenticate for phone-visibility tests');
    const limitedAdminToken = limitedAdminLogin.data.token;
    const limitedAdminUsers = await request('/api/users', { token: limitedAdminToken });
    const viewerRowBeforeGrant = limitedAdminUsers.data.users?.find(user => user.username === 'genre_file_viewer');
    const ownAdminRow = limitedAdminUsers.data.users?.find(user => user.username === 'phone_limited_admin');
    assert(limitedAdminUsers.status === 200 && ownAdminRow?.phone === '09120000003' &&
      viewerRowBeforeGrant?.phone === undefined && viewerRowBeforeGrant?.name === undefined &&
      viewerRowBeforeGrant?.jobTitle === undefined && viewerRowBeforeGrant?.avatar === undefined &&
      viewerRowBeforeGrant?.lastSeen === undefined,
      'regular admin sees their own profile but not other users’ private profile details by default');
    const regularAdminManagerCreate = await request('/api/users', {
      method: 'POST', token: limitedAdminToken,
      body: JSON.stringify({ username: 'unauthorized_manager', password: 'Unauthorized!2026', role: 'manager', name: 'Unauthorized Manager', phone: '09120000005' }),
    });
    assert(regularAdminManagerCreate.status === 403, 'regular admin cannot create or appoint another manager');

    const managerCreated = await request('/api/users', {
      method: 'POST', token,
      body: JSON.stringify({ username: 'policy_manager', password: 'PolicyManager!2026', role: 'manager', name: 'Policy Manager', phone: '09120000004' }),
    });
    assert(managerCreated.status === 200 && managerCreated.data.role === 'manager', 'admin can create a manager account');
    const managerLogin = await request('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username: 'policy_manager', password: 'PolicyManager!2026' }),
    });
    assert(managerLogin.status === 200 && ['manage_users', 'create_admins', 'suspend_users', 'add_shows', 'edit_shows', 'delete_shows', 'manage_genres', 'manage_settings', 'view_activity', 'view_user_details', 'export_reports'].every(permission => managerLogin.data.user?.permissions?.includes(permission)), 'manager receives every application permission immediately after login');
    const managerToken = managerLogin.data.token;
    // The manager, not a regular admin, decides which admin may see private profile data.
    const profileGrantByManager = await request('/api/users?id=' + limitedAdminCreated.data.id, {
      method: 'PUT', token: managerToken,
      body: JSON.stringify({ permissions: ['manage_users', 'create_admins', 'suspend_users', 'add_shows', 'edit_shows', 'delete_shows', 'manage_genres', 'manage_settings', 'view_activity', 'view_user_details', 'export_reports'] }),
    });
    assert(profileGrantByManager.status === 200, 'manager can grant the dedicated view_user_details permission to an admin');
    const limitedAdminUsersAfterGrant = await request('/api/users', { token: limitedAdminToken });
    const viewerRowAfterGrant = limitedAdminUsersAfterGrant.data.users?.find(user => user.username === 'genre_file_viewer');
    assert(viewerRowAfterGrant?.phone === '09120000002' && viewerRowAfterGrant?.name === 'Genre File Viewer' &&
      viewerRowAfterGrant?.jobTitle === 'پژوهشگر' && viewerRowAfterGrant?.deputy === 'مرکز طرح و برنامه' &&
      Object.hasOwn(viewerRowAfterGrant || {}, 'avatar') && Object.hasOwn(viewerRowAfterGrant || {}, 'lastSeen') &&
      viewerRowAfterGrant?.password === undefined && viewerRowAfterGrant?.passwordHash === undefined,
      'regular admin sees full non-secret user profile only after manager grants view_user_details; password data is never exposed');

    const peerManagerCreated = await request('/api/users', {
      method: 'POST', token: managerToken,
      body: JSON.stringify({ username: 'peer_manager', password: 'PeerManager!2026', role: 'manager', name: 'Peer Manager', phone: '09120000006' }),
    });
    assert(peerManagerCreated.status === 200, 'super admin can create a second manager for owner-authority coverage');
    const managerControlsPeerManager = await request('/api/users?id=' + peerManagerCreated.data.id, {
      method: 'PUT', token: managerToken, body: JSON.stringify({ newPassword: 'PeerReset!2026' }),
    });
    assert(managerControlsPeerManager.status === 200, 'manager has full authority to manage another manager account');

    const managerUserList = await request('/api/users', { token: managerToken });
    const managerViewerRow = managerUserList.data.users?.find(user => user.username === 'genre_file_viewer');
    assert(managerUserList.status === 200 && managerViewerRow?.phone === '09120000002' &&
      managerViewerRow?.name === 'Genre File Viewer' && managerViewerRow?.jobTitle === 'پژوهشگر' &&
      managerViewerRow?.deputy === 'مرکز طرح و برنامه' && Object.hasOwn(managerViewerRow || {}, 'lastSeen') &&
      Object.hasOwn(managerViewerRow || {}, 'avatar') && Object.hasOwn(managerViewerRow || {}, 'createdAt') &&
      Object.hasOwn(managerViewerRow || {}, 'online'),
      'manager can see complete non-secret user profile details in the user directory');
    const managerActivity = await request('/api/activity?limit=10', { token: managerToken });
    assert(managerActivity.status === 200 && Array.isArray(managerActivity.data.logs),
      'manager can read the activity report');
    const regularAdminCannotRestrictManager = await request('/api/users?id=' + managerCreated.data.id, {
      method: 'PUT', token: limitedAdminToken, body: JSON.stringify({ isActive: false }),
    });
    assert(regularAdminCannotRestrictManager.status === 403, 'regular admin cannot suspend or restrict a manager');
    const managerRestrictsAdmin = await request('/api/users?id=' + limitedAdminCreated.data.id, {
      method: 'PUT', token: managerToken, body: JSON.stringify({ permissions: ['export_reports'] }),
    });
    assert(managerRestrictsAdmin.status === 200, 'manager can restrict an admin account permissions');
    const restrictedAdminUsers = await request('/api/users', { token: limitedAdminToken });
    assert(restrictedAdminUsers.status === 403, 'restricted admin loses user-management permission without a new login');
    const managerPasswordReset = await request('/api/users?id=' + limitedAdminCreated.data.id, {
      method: 'PUT', token: managerToken, body: JSON.stringify({ newPassword: 'ManagerReset!2026' }),
    });
    assert(managerPasswordReset.status === 200, 'manager can reset another admin password');
    const revokedAdminSession = await request('/api/auth/me', { token: limitedAdminToken });
    assert(revokedAdminSession.status === 401, 'password reset revokes the target user’s active sessions');
    const resetAdminLogin = await request('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username: 'phone_limited_admin', password: 'ManagerReset!2026' }),
    });
    assert(resetAdminLogin.status === 200 && !!resetAdminLogin.data.token, 'target admin can sign in with the reset password without a forced-change prompt');

    const permissions = await request('/api/permissions', { token });
    assert(permissions.status === 200 && permissions.data.permissions.includes('manage_users'),
      'admin can retrieve the permission catalogue');
    const users = await request('/api/users', { token });
    assert(users.status === 200 && users.data.users.some(user => user.username === 'genre_file_viewer'),
      'admin can list managed user accounts');

    const genreId = 'integration-test-genre';
    const genreCreated = await request('/api/genres', {
      method: 'POST', token,
      body: JSON.stringify({
        id: genreId,
        nameFa: 'ژانر آزمایشی یکپارچه',
        name: 'Integration Test Genre',
        color: '#126B50',
        description: 'Genre API integration test',
        aliases: ['ژانر قدیمی آزمایشی'],
      }),
    });
    assert(genreCreated.status === 200 && genreCreated.data.genre?.id === genreId,
      'admin can create a custom genre');
    const visibleGenres = await request('/api/genres', { token: viewerToken });
    assert(visibleGenres.status === 200 && visibleGenres.data.genres.some(genre => genre.id === genreId),
      'viewer accounts can read the shared custom genre catalogue');
    const genreFixture = await request('/api/shows', {
      method: 'POST', token,
      body: JSON.stringify({ num: 900002, name: 'Genre Migration Fixture', category: 'ژانر آزمایشی یکپارچه' }),
    });
    assert(genreFixture.status === 200, 'show can be assigned to the custom genre');
    const genreUpdated = await request('/api/genres?id=' + genreId, {
      method: 'PUT', token,
      body: JSON.stringify({
        nameFa: 'ژانر آزمایشی به‌روزشده',
        name: 'Updated Integration Test Genre',
        color: '#227755',
        description: 'Updated genre test',
        aliases: ['ژانر آزمایشی یکپارچه'],
      }),
    });
    assert(genreUpdated.status === 200 && genreUpdated.data.migratedCount === 1,
      'renaming a custom genre migrates existing show categories');
    const migratedSearch = await request('/api/shows/search?q=' + encodeURIComponent('Genre Migration Fixture'), { token });
    const migratedShow = migratedSearch.data.shows?.find(show => Number(show.num) === 900002);
    assert(migratedShow?.category === 'ژانر آزمایشی به‌روزشده',
      'renamed custom genre is reflected in the searchable show record');
    const genreDeleted = await request('/api/genres?id=' + genreId, { method: 'DELETE', token });
    assert(genreDeleted.status === 200 && genreDeleted.data.affectedShows === 1,
      'deleting a custom genre deactivates it and clears its assigned show category');
    const clearedSearch = await request('/api/shows/search?q=' + encodeURIComponent('Genre Migration Fixture'), { token });
    const clearedShow = clearedSearch.data.shows?.find(show => Number(show.num) === 900002);
    assert(clearedShow?.category === '',
      'deactivated custom genre is removed from affected show records');
    const fixtureDeleted = await request('/api/shows?num=900002', { method: 'DELETE', token });
    assert(fixtureDeleted.status === 200, 'admin can delete the custom genre migration fixture');

    const tracked = await request('/api/analytics/track', {
      method: 'POST', token,
      body: JSON.stringify({ action: 'view_show', targetType: 'show', targetId: '900001', details: 'integration test' }),
    });
    assert(tracked.status === 200 && tracked.data.success, 'authenticated user actions can be recorded for analytics');
    const analytics = await request('/api/analytics/report?days=7', { token });
    assert(analytics.status === 200 && analytics.data.totals.views >= 1,
      'admin analytics report aggregates recorded activity');
    const activity = await request('/api/activity?limit=50', { token });
    assert(activity.status === 200 && activity.data.logs.some(log => log.action === 'view_show'),
      'activity log exposes the recorded audit event to an authorized admin');

    const logout = await request('/api/auth/logout', { method: 'POST', token, body: '{}' });
    assert(logout.status === 200 && logout.data.success, 'authenticated user can log out');
    const loggedOutMe = await request('/api/auth/me', { token });
    assert(loggedOutMe.status === 401, 'logged-out session token is rejected');

    console.log('API CRUD integration suite completed successfully.');
  } catch (error) {
    console.error(error.stack || error);
    console.error('API process output:\n' + output);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch {}
    await sleep(300);
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
