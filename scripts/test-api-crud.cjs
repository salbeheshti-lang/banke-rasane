/* eslint @typescript-eslint/no-require-imports: off */
const { spawn } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');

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

    const login = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert(login.status === 200 && !!login.data.token, 'default test admin can authenticate');
    const change = await request('/api/auth/change-password', {
      method: 'PUT',
      token: login.data.token,
      body: JSON.stringify({ oldPassword: 'admin', newPassword: 'SmokeTest!2026' }),
    });
    assert(change.status === 200 && !!change.data.token, 'first-login password change unlocks admin permissions');
    const token = change.data.token;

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
      category: 'سفر جاده‌ای',
      imdb: 'https://www.imdb.com/title/tt9876543/',
      wikipedia: '',
      videos: [],
      images: ['data:image/webp;base64,ZGVjb3I='],
      programImages: ['data:image/webp;base64,cG9zdGVy'],
      programLogo: 'data:image/webp;base64,ZGVjb3I=',
      tags: [],
      decorIncluded: false,
    };
    const created = await request('/api/shows', {
      method: 'POST', token, body: JSON.stringify(original),
    });
    assert(created.status === 200 && created.data.num === num, 'new fixture show is created');
    assert(created.data.programLogo === 'data:image/webp;base64,ZGVjb3I=', 'program logo is persisted and returned by show CRUD');
    assert(created.data.images?.[0] === 'data:image/webp;base64,ZGVjb3I=' && created.data.programImages?.[0] === 'data:image/webp;base64,cG9zdGVy', 'decor photos and programme artwork persist in separate collections');
    const editedClip = 'data:video/mp4;base64,AAAAFGZ0eXBpc29tAAAAAGlzb20yYXZjMQ==';
    const videoSave = await request(`/api/shows/${num}`, {
      method: 'PUT', token, body: JSON.stringify({ videos: [editedClip] }),
    });
    assert(videoSave.status === 200 && videoSave.data.videos?.[0] === editedClip,
      'edited MP4 clip is saved and returned by the show update endpoint');
    const videoReload = await request('/api/shows/search?q=BankResaneh%20CRUD%20Integration%20Fixture', { token });
    assert(videoReload.status === 200 && videoReload.data.shows?.find(show => show.num === num)?.videos?.[0] === editedClip,
      'edited MP4 clip survives a fresh archive read and remains available to the edit form');
    const capacitySave = await request(`/api/shows/${num}`, { method: 'PUT', token, body: JSON.stringify({ operationalCapacity: 'ظرفیت نمونه برای آزمون' }) });
    assert(capacitySave.status === 200 && capacitySave.data.operationalCapacity === 'ظرفیت نمونه برای آزمون' && capacitySave.data.videos?.[0] === editedClip, 'unrelated show edits preserve the previously saved video clip');
    const capacityReload = await request('/api/shows/search?q=BankResaneh%20CRUD%20Integration%20Fixture', { token });
    assert(capacityReload.status === 200 && capacityReload.data.shows?.[0]?.operationalCapacity === 'ظرفیت نمونه برای آزمون' && capacityReload.data.shows?.[0]?.videos?.[0] === editedClip, 'operational capacity and the saved video clip both persist after a fresh archive search');
    const editorCreated = await request('/api/users', { method: 'POST', token, body: JSON.stringify({ username: 'capacity_editor', password: 'EditorCap!2026', role: 'editor', name: 'Capacity Editor', phone: '09120000001' }) });
    assert(editorCreated.status === 200, 'admin can create an editor for capacity permission tests');
    const editorLogin = await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'capacity_editor', password: 'EditorCap!2026' }) });
    assert(editorLogin.status === 200 && !!editorLogin.data.token, 'editor can authenticate for capacity permission tests');
    const editorPassword = await request('/api/auth/change-password', { method: 'PUT', token: editorLogin.data.token, body: JSON.stringify({ oldPassword: 'EditorCap!2026', newPassword: 'EditorCapChanged!2026' }) });
    assert(editorPassword.status === 200 && !!editorPassword.data.token, 'editor completes the required first-login password change');
    const editorCapacityEdit = await request(`/api/shows/${num}`, { method: 'PUT', token: editorPassword.data.token, body: JSON.stringify({ operationalCapacity: 'تغییر غیرمجاز توسط ویراستار' }) });
    assert(editorCapacityEdit.status === 403, 'editor cannot change the admin-only operational capacity field');

    const sameRecordUpdate = await request('/api/shows/' + num, {
      method: 'PUT', token,
      body: JSON.stringify({ name: original.name, imdb: original.imdb, summary: 'Edited without changing identity' }),
    });
    assert(sameRecordUpdate.status === 200 && sameRecordUpdate.data.num === num,
      'editing the same record with unchanged name and IMDb does not self-trigger duplicate detection');

    const artworkUpdate = await request('/api/shows/' + num, {
      method: 'PUT', token,
      body: JSON.stringify({ programImages: ['data:image/webp;base64,cG9zdGVyMg=='] }),
    });
    assert(artworkUpdate.status === 200 && artworkUpdate.data.programImages?.[0] === 'data:image/webp;base64,cG9zdGVyMg==',
      'programme artwork can be updated without changing the decor photo collection');
    const artworkReload = await request('/api/shows/search?q=BankResaneh%20CRUD%20Integration%20Fixture', { token });
    const artworkFound = artworkReload.data.shows?.find(show => show.num === num);
    assert(artworkFound?.programImages?.[0] === 'data:image/webp;base64,cG9zdGVyMg==' && artworkFound?.images?.[0] === 'data:image/webp;base64,ZGVjb3I=',
      'programme artwork and decor photos remain separate after a fresh archive read');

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
      body: JSON.stringify({ username: 'genre_file_viewer', password: 'ViewerFile!2026', role: 'viewer', name: 'Genre File Viewer', phone: '09120000002' }),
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
    const storedCardImage = await request('/api/image/900001');
    assert(storedCardImage.status === 200 && typeof storedCardImage.data.raw === 'string',
      'stored-image endpoint serves the programme image saved during show creation');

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
    assert(limitedAdminUsers.status === 200 && ownAdminRow?.phone === '09120000003' && viewerRowBeforeGrant?.phone === undefined,
      'regular admin sees their own phone but not other users’ phones by default');
    const phoneGrant = await request('/api/users?id=' + limitedAdminCreated.data.id, {
      method: 'PUT', token,
      body: JSON.stringify({ permissions: ['manage_users', 'create_admins', 'suspend_users', 'add_shows', 'edit_shows', 'delete_shows', 'manage_genres', 'manage_settings', 'view_activity', 'view_user_phone', 'export_reports'] }),
    });
    assert(phoneGrant.status === 200, 'super admin can grant the dedicated view_user_phone permission');
    const limitedAdminUsersAfterGrant = await request('/api/users', { token: limitedAdminToken });
    const viewerRowAfterGrant = limitedAdminUsersAfterGrant.data.users?.find(user => user.username === 'genre_file_viewer');
    assert(viewerRowAfterGrant?.phone === '09120000002',
      'regular admin sees other users’ phone numbers only after super-admin permission grant');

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
