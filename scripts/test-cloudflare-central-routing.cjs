/* eslint @typescript-eslint/no-require-imports: off */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const api = read('src/lib/api.ts');
const serverAuth = read('src/lib/server-auth.ts');
const centralApiUrl = read('src/lib/central-api-url.ts');
const centralAuthClient = read('src/lib/central-auth-client.ts');
const electronCors = read('worker/electron-cors.js');
const page = read('src/app/page.tsx');
const genreFile = read('src/app/api/central/v1/genres/[id]/file/route.ts');
const mediaRoute = read('src/app/api/media/[id]/route.ts');
const pdfRoute = read('src/app/api/export-pdf/route.ts');
const legacySocialPublish = read('src/app/api/publish-social/route.ts');
const catchAll = read('src/app/api/[...path]/route.ts');
const wrangler = read('wrangler.jsonc');
const docs = read('docs/BACKBLAZE-B2-SETUP.md');
const cloudflareWorkflow = read('.github/workflows/cloudflare-preview.yml');
const centralUsersRoute = read('src/app/api/central/v1/users/route.ts');
const centralUserUpdateRoute = read('src/app/api/central/v1/users/[id]/route.ts');
const localApiService = read('mini-services/api-service/index.js');
const qaDeployWorkflow = read('.github/workflows/deploy-central-qa.yml');

assert.match(api, /const SERVER_URL_SOURCE_KEY = 'bankresaneh_server_url_source'/,
  'Cloudflare server overrides must have an explicit provenance marker');
const storedBase = api.slice(api.indexOf('function getStoredApiBase()'), api.indexOf('export function getApiBase()'));
assert.match(storedBase, /if \(isHostedPreview\(\)\)[\s\S]*SERVER_URL_SOURCE_KEY[\s\S]*!== 'manual'[\s\S]*return null/,
  'legacy localStorage server_url values must not bypass the Cloudflare central D1/B2 API');
assert.match(storedBase, /isRenderHost[\s\S]*if \(isRenderHost \|\|/,
  'Cloudflare must ignore previously saved Render URLs even when they were manually selected in an older build');
const setter = api.slice(api.indexOf('export function setApiBase'), api.indexOf('/** Last authenticated identity'));
assert.match(setter, /localStorage\.setItem\(SERVER_URL_SOURCE_KEY, 'manual'\)/,
  'an explicit server selection in Settings must remain supported');
assert.match(setter, /localStorage\.removeItem\(SERVER_URL_SOURCE_KEY\)/,
  'resetting the server must restore the Cloudflare central API');
assert.match(api, /export function usesCentralApi\(\): boolean \{ return \(isHostedPreview\(\) && !getStoredApiBase\(\)\) \|\| isDesktopCentralWorkerEnabled\(\); \}/,
  'hosted previews and explicitly configured Electron Worker mode must use central D1/B2');
assert.match(api, /getDesktopCentralWorkerOrigin\(\) \|\| getStoredApiBase\(\)/);
assert.match(api, /fetch\(getCentralApiUrl\(path\)/);
assert.match(centralApiUrl, /config\.mode !== 'cloudflare-worker'/);
assert.match(centralApiUrl, /parsed\.protocol !== 'https:'/);
assert.match(centralAuthClient, /getCentralApiUrl\('auth\/challenge'\)/);
assert.match(centralAuthClient, /getCentralApiUrl\('auth\/login'\)/);
assert.match(electronCors, /ELECTRON_ORIGINS/);
assert.match(electronCors, /Origin not allowed/);
assert.match(electronCors, /openNextWorker\.fetch\(request, env, ctx\)/);
assert.match(wrangler, /"main": "worker\/electron-cors\.js"/);

assert.match(serverAuth, /authenticateCentralRequest, getCentralDatabase/,
  'Next.js route authentication must support the central D1 session store');
assert.match(serverAuth, /explicitCustomBackend/,
  'only an explicitly selected and allow-listed VPS origin may bypass central D1 auth');
const genreClient = api.slice(api.indexOf('async getGenreFileInfo'), api.indexOf('async getUsers()'));
assert.match(genreClient, /usesCentralApi\(\)[\s\S]*centralRequest<\{ name: string; type: string; size: number; updatedAt: number \}>\('\/genres\//,
  'genre attachment metadata must be read from the central D1 route');
assert.match(genreClient, /centralRequest<\{ success: boolean; id\?: string; size\?: number \}>\('\/genres\//,
  'genre attachment uploads must use the central D1/B2 route');
assert.match(genreClient, /getCentralApiUrl\('genres\/' \+ id \+ '\/file\?download=1'\)/,
  'genre attachment downloads must stream from the configured central Worker D1/B2 route');
assert.match(genreClient, /centralRequest<\{ success: boolean \}>\('\/genres\//,
  'genre attachment deletion must use the central D1/B2 route');
assert.match(genreFile, /presignB2[\s\S]*verifyB2ObjectSha256[\s\S]*media_objects/,
  'genre attachments must be stored and checksum-verified in B2 with metadata in D1');
assert.match(mediaRoute, /presignB2[\s\S]*media_objects[\s\S]*Range/,
  'public image/video references must stream from B2 and support byte-range requests');
assert.match(api, /async updateProfile\(data: Partial<User>\)\s*\{\s*if \(usesCentralApi\(\)\)\s*\{\s*const result = await api\.updateProfileCentral\(data\)/,
  'profile edits must save directly to the central D1 profile route');
assert.match(pdfRoute, /SELECT setting_json FROM app_settings[\s\S]*presignB2/,
  'PDF report settings and logo must be read from D1/B2 without a Render round trip');
assert.match(pdfRoute, /if \(!apiBase\)[\s\S]*status: 503/,
  'PDF export must fail closed when neither central D1 nor an explicitly selected custom backend is available');
assert.match(legacySocialPublish, /if \(!apiBase\)[\s\S]*status: 503/,
  'legacy social publishing must fail closed instead of constructing a relative or Render-backed request');


const mainWrangler = wrangler.split(/"env"\s*:/)[0];
assert.ok(!mainWrangler.includes('BANKRESANEH_API_BASE') && !wrangler.includes('BANKRESANEH_API_BASE') && !wrangler.includes('onrender.com'),
  'Main and QA Workers must not be configured with a Render API origin');
assert.ok(!cloudflareWorkflow.includes('onrender.com') && !cloudflareWorkflow.includes('API_ALLOWLIST'),
  'Cloudflare deployment and live verification must not depend on a Render API service');
assert.match(catchAll, /function isCloudflareRuntime\(\)[\s\S]*if \(isCloudflareRuntime\(\)\)[\s\S]*status: 503/,
  'Cloudflare catch-all must fail closed before reading any stale API_BASE binding');
assert.ok(catchAll.indexOf('if (isCloudflareRuntime())') < catchAll.indexOf('const apiBase = process.env.BANKRESANEH_API_BASE') &&
  !catchAll.includes('cloudflareEnv.BANKRESANEH_API_BASE'),
  'Cloudflare must fail closed before the local-only proxy and never read a stale Worker API binding');
assert.match(serverAuth, /function isCloudflareRuntime\(\)[\s\S]*if \(isCloudflareRuntime\(\)\) return ''/,
  'Cloudflare server auth must default to central D1 and ignore stale BANKRESANEH_API_BASE bindings');
assert.match(serverAuth, /if \(isCloudflareRuntime\(\) && !explicitCustomBackend && !centralDb\)[\s\S]*central-d1-not-configured/,
  'Cloudflare auth must fail with an unavailable status when D1 is missing, never fall back to a remote API');

assert.match(serverAuth, /isRenderHost[\s\S]*if \(cloudflare && isRenderHost\) return null/,
  'Cloudflare must reject explicitly selected Render origins even if they remain in the allowlist');
assert.ok(qaDeployWorkflow.includes("q?.name!=='bankresaneh-visual-preview-qa'") &&
  qaDeployWorkflow.includes("q?.d1_databases?.[0]?.database_id!=='aba67e74-fc32-4d6c-b24e-d63df652d733'") &&
  qaDeployWorkflow.includes("q?.vars?.B2_BUCKET!=='bankresaneh-media-test'"),
  'QA deployment must verify the exact QA Worker, D1 database and test B2 bucket from env.qa');
assert.ok((qaDeployWorkflow.match(/--env qa/g) || []).length >= 5,
  'QA migrations, secret operations and Worker deployment must all explicitly target env.qa');
assert.ok(qaDeployWorkflow.includes('wrangler deploy --env qa --config wrangler.jsonc') &&
  qaDeployWorkflow.includes('wrangler d1 migrations apply bankresaneh-central-qa --env qa --remote --config wrangler.jsonc'),
  'QA deployment commands must never fall back to the top-level Main Worker or Main D1 configuration');
assert.match(docs, /Main Worker must not proxy normal application requests to Render/,
  'storage architecture documentation must describe the D1/B2 Worker as the Main data plane');

assert.match(centralUsersRoute, /role === 'admin' && !Array\.isArray\(body\.permissions\) \? 'NONE'/,
  'new admin accounts must default to no permissions until the manager grants them');
assert.match(centralUsersRoute, /viewer\.role === 'admin' && hasCentralPermission\(viewer, 'manage_users'\)/,
  'admins with user-management access must see all non-secret user profile fields by default');
assert.match(centralUserUpdateRoute, /viewer\.role === 'admin' && hasCentralPermission\(viewer, 'manage_users'\)/,
  'admin user-update responses must include the same non-secret profile fields as the user directory');
assert.ok(page.includes("!['view_user_phone', 'view_user_details'].includes(perm)") &&
  page.includes('مدیرانی که مجوز «مدیریت کاربران» دارند، به‌صورت خودکار عکس و اطلاعات غیرمحرمانهٔ پروفایل همهٔ کاربران را می‌بینند'),
  'obsolete per-field profile visibility toggles are hidden and the default manager policy is explained');
assert.match(centralUsersRoute, /requestedPermissions\.filter\(\(permission\) => !actor\.permissions\.includes\(permission\)\)/,
  'an admin creating another admin cannot grant permissions the actor does not possess');
assert.match(centralUsersRoute, /now, storedPermissions/,
  'new user creation must persist the manager-approved permission set rather than an empty legacy default');
assert.match(centralUserUpdateRoute, /else if \(targetRole !== 'admin' && newRole === 'admin'\)[\s\S]*newPermissions = 'NONE'/,
  'promoting a viewer to admin must not inherit the legacy full-admin permission default');
assert.match(centralUserUpdateRoute, /newRole === 'admin'[\s\S]*actor\.permissions\.includes\(permission as CentralPermission\)/,
  'admin promotions must not grant permissions beyond the acting admin permissions');

assert.ok(localApiService.includes("const storedPermissions = requestedPermissions.join(',') || 'NONE';"),
  'the desktop local API must also persist explicit least-privilege admin permissions');
assert.match(localApiService, /newRole === 'manager' && admin\.role !== 'manager'/,
  'an admin must not promote a viewer or another account to manager in the desktop API');
assert.match(localApiService, /newRole === 'admin'[\s\S]*hasPermission\(admin, permission\)/,
  'the desktop API must prevent admins from granting permissions they do not hold');

console.log('PASS Cloudflare and desktop role permissions stay manager-controlled.');
