import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_BRANDING } from '@/lib/branding';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { gateAuthenticated, getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { resolveReportDate, formatJalaliFull } from '@/lib/jalali-date';
import { faDigits, faNum, fixZwnj, normalizePersianDisplay } from '@/lib/persian-text';
import { cleanReportCategory } from '@/lib/report-category';
import { applyRtlDigitFixToDoc } from '@/lib/pdf-rtl-digits';
import { buildPersianReportPublicationText } from '@/lib/report-publication-text';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Logo loading strategy: try the local filesystem first (works on Node /
// Electron / standalone builds where process.cwd()/public exists), then fall
// back to fetching the asset over HTTP from the deployed origin. The HTTP
// fallback is what makes the logos appear on Cloudflare Workers, where `fs`
// is unavailable and `process.cwd()/public` does not resolve to the bundled
// assets — the Worker serves /banke-rasane-logo.png etc. as static assets.
async function fetchStaticAssetAsDataUrl(request: NextRequest, assetPath: string): Promise<string> {
  const normalizedPath = assetPath.replace(/^\/+/, '');

  // 1. Cloudflare Workers Static Assets binding. A same-origin HTTP fetch can
  // re-enter the Worker; the binding reads the packaged asset directly.
  try {
    const context = getCloudflareContext();
    const assets = (context.env as unknown as {
      ASSETS?: { fetch: (request: Request) => Promise<Response> };
    }).ASSETS;
    if (assets?.fetch) {
      const response = await assets.fetch(new Request(new URL('/' + normalizedPath, request.url)));
      if (response.ok) {
        const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (/^image\/(?:png|jpeg|webp|gif)$/i.test(mime)) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length > 0) return `data:${mime};base64,${bytes.toString('base64')}`;
        }
      }
    }
  } catch (error) {
    console.warn('[PDF] Cloudflare static asset binding unavailable; trying filesystem/origin:', String(error).slice(0, 180));
  }

  // 2. Local filesystem (Node / Electron / standalone).
  try {
    const candidate = path.join(process.cwd(), 'public', normalizedPath);
    if (fs.existsSync(candidate)) {
      const buf = fs.readFileSync(candidate);
      const ext = path.extname(normalizedPath).slice(1).toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'webp' ? 'image/webp' : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    }
  } catch { /* not on a filesystem-backed runtime — fall through to HTTP */ }

  // 3. HTTP fetch from the deployed origin (Cloudflare Worker / Render / any
  //    deployment that serves /public as static assets).
  try {
    const origin = request.nextUrl.origin;
    const url = new URL('/' + normalizedPath, origin).toString();
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
    if (response.ok) {
      const mime = (response.headers.get('content-type') || 'image/png').split(';')[0].trim();
      if (/^image\//i.test(mime) || mime === 'application/octet-stream') {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length) return `data:${mime};base64,${buf.toString('base64')}`;
      }
    }
  } catch { /* origin fetch failed — logo will be omitted */ }
  console.warn('[PDF] Logo asset not found via Cloudflare binding, fs, or origin fetch:', normalizedPath);
  return '';
}

async function getClientLogoDataUrl(request: NextRequest): Promise<string> {
  const colorLogo = await fetchStaticAssetAsDataUrl(request, path.basename(CLIENT_BRANDING.logoColorPath));
  if (colorLogo) return colorLogo;
  return fetchStaticAssetAsDataUrl(request, path.basename(CLIENT_BRANDING.logoWhitePath));
}

function getAppLogoDataUrl(request: NextRequest): Promise<string> {
  return fetchStaticAssetAsDataUrl(request, 'banke-rasane-logo.png');
}

type ShowRow = {
  num?: number;
  name?: string;
  category?: string;
  source?: string;
  releaseYear?: string;
  size?: string;
  viewers?: string;
  style?: string;
  layout?: string;
  elements?: string;
  materials?: string;
  colors?: string;
  lighting?: string;
  summary?: string;
  decorSummary?: string;
  descriptionFa?: string;
  operationalCapacity?: string;
  country?: string;
  effects?: string;
  youtube?: string;
  imdb?: string;
  wikipedia?: string;
  socialPost?: string;
  tags?: string[];
  videos?: string[];
  isFilm?: boolean;
  decorIncluded?: boolean;
};

const text = (value: unknown, fallback = '—') =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export async function POST(request: NextRequest) {
  // Any authenticated user may download a ready-made archive report.
  // Only report-template customization remains restricted to managers/admins.
  let user: any;
  let isCloudflareWorker = false;
  try { getCloudflareContext(); isCloudflareWorker = true; } catch {}
  const selectedApiBase = (request.headers.get('x-bankresaneh-api-base') || '').trim();
  const useCentralAuth = isCloudflareWorker && (!selectedApiBase || selectedApiBase === new URL(request.url).origin);
  if (useCentralAuth) {
    const db = await getCentralDatabase();
    if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    user = await authenticateCentralRequest(request);
    if (!user) return NextResponse.json({ error: 'لطفاً وارد برنامه شوید' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  } else {
    const gate = await gateAuthenticated(request);
    if (!gate.ok) {
      return NextResponse.json(
        { error: gate.status === 401 ? 'لطفاً وارد برنامه شوید' : 'سرویس احراز هویت موقتاً در دسترس نیست؛ دوباره تلاش کنید' },
        { status: gate.status, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    user = gate.user;
  }

  try {
    const body = await request.json();
    if (!Array.isArray(body.shows) || body.shows.length === 0) {
      return NextResponse.json({ error: 'هیچ برنامه‌ای برای گزارش انتخاب نشده است' }, { status: 400 });
    }
    if (body.shows.length > 5000) {
      return NextResponse.json({ error: 'حداکثر ۵۰۰۰ برنامه در هر گزارش قابل خروجی است' }, { status: 413 });
    }

    // Cloudflare Workers FREE plan aborts pdfmake generation with
    // "Worker exceeded resource limits" (PDF build costs 1-2s of CPU vs the
    // 10ms free-plan allowance). Tell the UI to generate the report in the
    // BROWSER instead (src/lib/pdf-client.ts — same doc definition, unlimited
    // client CPU). Node runtimes (Electron/standalone) keep serving the PDF
    // from this route.
    try {
      getCloudflareContext();
      return NextResponse.json(
        {
          error: 'تولید سمت سرور PDF روی پلن رایگان Cloudflare ممکن نیست؛ گزارش در مرورگر شما ساخته می‌شود.',
          pdfMode: 'client',
        },
        {
          status: 503,
          headers: {
            'Cache-Control': 'no-store',
            'x-bankresaneh-pdf-mode': 'client',
          },
        },
      );
    } catch {
      // Not in the Cloudflare Workers runtime — continue with Node generation.
    }

    const shows = body.shows as ShowRow[];
    // Report date — pure-JS Jalali conversion. Never trust the runtime's
    // fa-IR calendar data (bundled Bun/Node builds with stripped ICU silently
    // return a Gregorian date with Persian digits). The date picked in the
    // export modal travels in body.reportDate and is validated; anything
    // absent/invalid falls back to today in Tehran.
    const todayFa = formatJalaliFull(resolveReportDate(body.reportDate));
    const faPercent = (ratio: number) => faDigits((ratio * 100).toFixed(1)).replace('.', '٫') + '٪';
    // Report settings and logos are read from the backend that owns the
    // session. A disallowed client-selected origin must not hard-fail the
    // report (it produced the phantom 403 "سرور انتخاب‌شده…" on preview
    // gateways); fall back to the configured backend instead.
    const apiBase = getApiBaseForRequest(request) || getConfiguredApiBase();
    const authorization = request.headers.get('Authorization') || '';
    if (!apiBase) return NextResponse.json({ error: 'سرور انتخاب‌شده در فهرست سرورهای مجاز نیست' }, { status: 403 });

    const settingsResponse = await fetch(apiBase + '/api/settings/report', {
      headers: { Authorization: authorization },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (!settingsResponse.ok) {
      return NextResponse.json({ error: 'دریافت تنظیمات گزارش از سرور انتخاب‌شده ناموفق بود' }, { status: settingsResponse.status });
    }
    const saved = await settingsResponse.json();
    // Only administrators/managers may customize the report template.
    // Enforce this on the server too; hiding edit controls in the UI is not
    // an authorization boundary.
    const canCustomizeReport = user.role === 'admin' || user.role === 'manager' || user.isSuperAdmin === true;
    const title = canCustomizeReport ? text(body.title, saved.title) : text(saved.title);
    const subtitle = canCustomizeReport ? text(body.subtitle, saved.subtitle) : text(saved.subtitle);
    const organization = canCustomizeReport ? text(body.organization, saved.organization) : text(saved.organization);
    const reportText = canCustomizeReport ? text(body.reportText, saved.reportText) : text(saved.reportText);

    // Organization logo (uploaded by admin via Settings) — appears in the
    // header of every page and on the cover.
    let logoDataUrl = '';
    const logoResponse = await fetch(apiBase + '/api/settings/logo', {
      headers: { Authorization: authorization },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (logoResponse.ok) {
      const logoBytes = Buffer.from(await logoResponse.arrayBuffer());
      // Ignore an empty settings-logo response so the official bundled logo
      // remains visible on the cover and every running header.
      if (logoBytes.byteLength >= 100) {
        const mime = logoResponse.headers.get('content-type') || 'image/png';
        logoDataUrl = `data:${mime};base64,${logoBytes.toString('base64')}`;
      }
    }
    const clientLogoDataUrl = await getClientLogoDataUrl(request);
    const appLogoDataUrl = await getAppLogoDataUrl(request);
    const categories = new Map<string, number>();
    for (const show of shows) {
      const category = cleanReportCategory(text(show.category, 'سایر'), 'سایر');
      categories.set(category, (categories.get(category) || 0) + 1);
    }
    const categoryRows = [...categories.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => [category, faNum(count), faPercent(count / shows.length)]);

    // Fixed report branding only: the BankResaneh app logo and organization
    // logo. Program posters, gallery photos and per-program artwork are never
    // included in the PDF.
    const organizationLogoDataUrl = logoDataUrl || clientLogoDataUrl;
    if (!appLogoDataUrl || !organizationLogoDataUrl) {
      return NextResponse.json({ error: 'لوگوی رسمی بانک رسانه یا سازمان برای PDF در دسترس نیست؛ فایل ناقص ساخته نشد.' }, { status: 503 });
    }

    const pdfModule: any = await import('@digicole/pdfmake-rtl');
    const pdfMake: any = pdfModule.default || pdfModule;
    // Embed the RTL and Latin font files into the bundle. Filesystem-based
    // font paths break in standalone packaging and Cloudflare Workers.
    const virtualFonts: any = await import('@digicole/pdfmake-rtl/build/vfs_fonts');
    const fontFiles = virtualFonts.default || virtualFonts;
    for (const [filename, base64] of Object.entries(fontFiles)) {
      pdfMake.virtualfs.writeFileSync(filename, Buffer.from(String(base64), 'base64'));
    }
    pdfMake.addFonts({
      Cairo: {
        normal: 'Cairo-Regular.ttf',
        bold: 'Cairo-Bold.ttf',
        italics: 'Cairo-Light.ttf',
        bolditalics: 'Cairo-SemiBold.ttf',
      },
      Roboto: {
        normal: 'Roboto-Regular.ttf',
        bold: 'Roboto-Medium.ttf',
        italics: 'Roboto-Italic.ttf',
        bolditalics: 'Roboto-MediumItalic.ttf',
      },
    });

    const brandGreen = '#075B3B';
    const lightGreen = '#E8F5EE';

    // ── Running header on EVERY page: fixed BankResaneh + organization logos.
    const headerColumns: any[] = [];
    if (appLogoDataUrl) headerColumns.push({ width: 36, stack: [{ image: appLogoDataUrl, fit: [28, 22], alignment: 'center' }], alignment: 'center', margin: [0, 0, 0, 0] });
    headerColumns.push({
      width: '*',
      stack: [
        { text: title, alignment: 'center', fontSize: 8, color: brandGreen, bold: true },
        { text: CLIENT_BRANDING.organizationFa, alignment: 'center', fontSize: 6.5, color: '#64748B', margin: [0, 2, 0, 0] },
      ],
      margin: [0, 1, 0, 0],
    });
    if (organizationLogoDataUrl) headerColumns.push({ width: 36, stack: [{ image: organizationLogoDataUrl, fit: [28, 22], alignment: 'center' }], alignment: 'center', margin: [0, 0, 0, 0] });

    const docDefinition: any = {
      pageSize: 'A4',
      pageOrientation: 'portrait',
      pageMargins: [32, 58, 32, 48],
      rtl: true,
      info: {
        title,
        subject: subtitle,
        author: organization,
        creator: 'بانک رسانه',
      },
      defaultStyle: { fontSize: 9, alignment: 'right', lineHeight: 1.18 },
      styles: {
        coverTitle: { fontSize: 26, bold: true, color: brandGreen, alignment: 'center', margin: [0, 6, 0, 4] },
        coverSubtitle: { fontSize: 12, color: '#475569', alignment: 'center', margin: [0, 0, 0, 10] },
        title: { fontSize: 22, bold: true, color: brandGreen, alignment: 'center', margin: [0, 8, 0, 6] },
        subtitle: { fontSize: 11, color: '#475569', alignment: 'center', margin: [0, 0, 0, 12] },
        section: { fontSize: 14, bold: true, color: brandGreen, margin: [0, 16, 0, 8] },
        small: { fontSize: 8, color: '#64748B' },
      },
      // Both official logos are required in the running header on EVERY
      // page, including the cover (which also carries the larger logo lockup).
      header: () => ({
        margin: [32, 8, 32, 4],
        columns: headerColumns,
        columnGap: 10,
      }),
      footer: (page: number, pages: number) => {
        if (page === 1) return null;
        return {
          margin: [32, 0, 32, 14],
          columns: [
            { text: organization, fontSize: 8, color: '#64748B', alignment: 'right' },
            { text: CLIENT_BRANDING.organizationFa, fontSize: 8, color: '#64748B', alignment: 'center' },
            { text: `صفحه ${faDigits(page)} از ${faDigits(pages)}`, fontSize: 8, color: '#64748B', alignment: 'left' },
          ],
        };
      },
      content: [
        // ────────────────────────────────────────────────────────────────
        // DEDICATED COVER PAGE (جلد) — portrait A4, EVERYTHING centered.
        //
        // pdfmake-rtl quirk (verified empirically): `alignment` coming from
        // named styles is IGNORED (defaultStyle right wins), and top-level
        // rich-text arrays lose node-level alignment too. What reliably
        // centers: plain strings with INLINE alignment, images, and rich
        // arrays whose EVERY run carries alignment:'center' (optionally
        // wrapped in a stack). The cover below only uses safe constructs.
        // ────────────────────────────────────────────────────────────────
        {
          stack: [
            { text: 'گزارش رسمی آرشیو برنامه‌ها', fontSize: 9, color: '#64748B', alignment: 'center', margin: [0, 40, 0, 0], characterSpacing: 2 },
            // Main application logo — prominent, centered.
            ...(appLogoDataUrl ? [{ image: appLogoDataUrl, fit: [120, 80], alignment: 'center', margin: [0, 26, 0, 0] }] : []),
            { text: 'بانک رسانه', fontSize: 24, bold: true, color: brandGreen, alignment: 'center', margin: [0, 10, 0, 30] },
            // Thin decorative divider.
            {
              table: { widths: ['*'], body: [[{ text: '', fillColor: brandGreen, margin: [0, 1.2, 0, 1.2] }]] },
              layout: 'noBorders',
              margin: [110, 0, 110, 34],
            },
            // Organization logo (uploaded by admin) — prominent, centered.
            ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, fit: [120, 80], alignment: 'center', margin: [0, 0, 0, 12] }] : []),
            // Organization name + preparation date on one centered line.
            {
              stack: [{
                text: [
                  { text: organization, bold: true, color: '#334155', alignment: 'center' },
                  { text: '   |   تاریخ تهیه: ', color: '#475569', alignment: 'center' },
                  { text: todayFa, color: '#475569', alignment: 'center' },
                ],
                fontSize: 11, alignment: 'center', margin: [0, 2, 0, 0],
              }],
              alignment: 'center',
            },
            { text: title, fontSize: 24, bold: true, color: brandGreen, alignment: 'center', margin: [0, 46, 0, 6] },
            { text: subtitle, fontSize: 12, color: '#475569', alignment: 'center', margin: [0, 0, 0, 0] },
          ],
          pageBreak: 'after',
        },
        // ────────────────────────────────────────────────────────────────
        // REPORT INFO PAGE — the original opening structure kept intact
        // (brand band, two-logo row, summary stats), with the title and
        // subtitle switched to INLINE centering so they actually center
        // under the pdfmake-rtl style-alignment quirk.
        // ────────────────────────────────────────────────────────────────
        // Top brand band: app logo + app name on a green ribbon.
        {
          table: {
            widths: ['*'],
            body: [[{
              columns: [
                ...(appLogoDataUrl ? [{ image: appLogoDataUrl, width: 34, alignment: 'right' }] : []),
                { text: 'بانک رسانه', color: '#FFFFFF', bold: true, fontSize: 15, alignment: 'left', margin: [0, 6, 0, 0] },
              ],
              fillColor: brandGreen,
              margin: [14, 10, 14, 10],
            }]],
          },
          layout: 'noBorders',
          margin: [0, 0, 0, 24],
        },
        // The two fixed report marks only: BankResaneh app logo + organization logo.
        ...((appLogoDataUrl || organizationLogoDataUrl) ? [{
          columns: [
            ...(appLogoDataUrl ? [{ width: '*', stack: [{ image: appLogoDataUrl, fit: [72, 44], alignment: 'center' }], alignment: 'center' }] : []),
            ...(organizationLogoDataUrl ? [{ width: '*', stack: [{ image: organizationLogoDataUrl, fit: [72, 44], alignment: 'center' }], alignment: 'center' }] : []),
          ],
          columnGap: 24,
          alignment: 'center',
          margin: [0, 8, 0, 12],
        }] : []),
        // Report title + subtitle — inline centering (styles are ignored by
        // pdfmake-rtl for alignment).
        { text: title, fontSize: 20, bold: true, color: brandGreen, alignment: 'center', margin: [0, 6, 0, 4] },
        { text: subtitle, fontSize: 11, color: '#475569', alignment: 'center', margin: [0, 0, 0, 12] },
        // Decorative divider (a thin colored line via a one-row table).
        {
          table: { widths: ['*'], body: [[{ text: '', fillColor: brandGreen, margin: [0, 1, 0, 1] }]] },
          layout: 'noBorders',
          margin: [40, 0, 40, 18],
        },
        // Organization + date row.
        {
          columns: [
            { text: [{ text: 'تهیه‌کننده: ', bold: true, color: '#334155' }, { text: organization, color: '#334155' }], alignment: 'right', fontSize: 10 },
            { text: [{ text: 'تاریخ تهیه: ', bold: true, color: '#334155' }, { text: todayFa, color: '#334155' }], alignment: 'left', fontSize: 10 },
          ],
          margin: [0, 0, 0, 20],
        },
        // Summary stat cards.
        { text: 'خلاصه اجرایی', style: 'section', alignment: 'center' },
        {
          table: {
            widths: ['*', '*', '*'],
            body: [[
              { text: `تعداد برنامه‌ها\n${faNum(shows.length)}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
              { text: `تعداد ژانرها\n${faNum(categories.size)}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
              { text: `تاریخ گزارش\n${todayFa}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
            ]],
          },
          layout: 'noBorders',
          margin: [0, 0, 0, 16],
        },
        // Organization identity text; the organization mark is already in
        // the shared two-logo header on this and every subsequent page.
        { text: CLIENT_BRANDING.organizationFa, alignment: 'center', fontSize: 9, color: '#334155', margin: [0, 0, 0, 8] },

        // ────────────────────────────────────────────────────────────────
        // BODY — genre distribution + detailed program list. `before` break
        // starts the body on a fresh page without leaving a blank page when
        // the info page happens to end exactly at a page boundary.
        // ────────────────────────────────────────────────────────────────
          // ── BODY: headings flow naturally; only the cover has a forced page break.
        { text: 'توزیع برنامه‌ها بر اساس ژانر', style: 'section', keepWithNext: true },
        {
          table: {
            headerRows: 1,
            widths: ['*', 90, 90],
            body: [
              [
                { text: 'دسته‌بندی', bold: true, color: '#FFFFFF', fillColor: brandGreen },
                { text: 'تعداد', bold: true, color: '#FFFFFF', fillColor: brandGreen, alignment: 'center' },
                { text: 'سهم از کل', bold: true, color: '#FFFFFF', fillColor: brandGreen, alignment: 'center' },
              ],
              ...categoryRows,
            ],
          },
          layout: 'lightHorizontalLines',
          margin: [0, 0, 0, 8],
        },
        { text: 'فهرست تفصیلی برنامه‌ها', style: 'section', pageBreak: 'before', keepWithNext: true, margin: [0, 10, 0, 6] },
        ...shows.flatMap((show, index) => {
          const metadata = ([
            ['کشور', normalizePersianDisplay(text(show.country, ''))],
            ['منبع', text(show.source, '')],
            ['اندازه', normalizePersianDisplay(text(show.size, ''))],
            ['سبک', normalizePersianDisplay(text(show.style, ''))],
            ['تماشاگر', normalizePersianDisplay(text(show.viewers, ''))],
            ['جلوه‌ها', normalizePersianDisplay(text(show.effects, ''))],
            ['چیدمان', normalizePersianDisplay(text(show.layout, ''))],
            ['نور', normalizePersianDisplay(text(show.lighting, ''))],
            ['عناصر', normalizePersianDisplay(text(show.elements, ''))],
            ['مصالح', normalizePersianDisplay(text(show.materials, ''))],
            ['رنگ', normalizePersianDisplay(text(show.colors, ''))],
            ['ظرفیت بهره‌برداری', normalizePersianDisplay(text(show.operationalCapacity, ''))],
            ['برچسب‌ها', text((show.tags || []).join('، '), '')],
            ['ویدئوها', text((show.videos || []).join('، '), '')],
            ['یوتیوب', text(show.youtube, '')],
            ['IMDb', text(show.imdb, '')],
            ['ویکی‌پدیا', text(show.wikipedia, '')],
          ] as Array<[string, string]>).filter(([, value]) => value.trim() !== '');
          const summary = normalizePersianDisplay(show.summary || '').trim();
          const decorSummary = normalizePersianDisplay(show.decorSummary || '').trim();
          const description = normalizePersianDisplay(show.descriptionFa || '').trim();
          const socialPost = buildPersianReportPublicationText(show);
          return [
            {
              text: [
                { text: faDigits(index + 1) + ' ـ ', color: brandGreen, bold: true },
                { text: fixZwnj(text(show.name)), color: brandGreen, bold: true },
              ],
              fontSize: 12,
              margin: [0, 12, 0, 2],
              keepWithNext: true,
            },
            { text: fixZwnj(cleanReportCategory(text(show.category, 'سایر'), 'سایر')), fontSize: 8, color: '#64748B', margin: [0, 0, 0, 6], keepWithNext: metadata.length > 0 || !!summary || !!decorSummary || !!description },
            ...(metadata.length ? [{
              table: {
                widths: [88, '*'],
                body: metadata.map(([label, value]) => [
                  { text: label, bold: true, color: '#475569', fillColor: '#F1F5F9', fontSize: 8 },
                  { text: value, color: '#334155', fontSize: 8 },
                ]),
              },
              layout: {
                hLineColor: () => '#E2E8F0',
                vLineColor: () => '#E2E8F0',
                paddingLeft: () => 5,
                paddingRight: () => 5,
                paddingTop: () => 3,
                paddingBottom: () => 3,
              },
              margin: [0, 0, 0, 7],
            }] : []),
            ...(summary ? [
              { text: 'خلاصه محتوایی برنامه', bold: true, color: brandGreen, fontSize: 9, margin: [0, 3, 0, 2], keepWithNext: true },
              { text: summary, fontSize: 9, color: '#334155', lineHeight: 1.2, margin: [0, 0, 0, 6] },
            ] : []),
            ...(decorSummary ? [
              { text: 'خلاصه دکور', bold: true, color: brandGreen, fontSize: 9, margin: [0, 3, 0, 2], keepWithNext: true },
              { text: decorSummary, fontSize: 9, color: '#334155', lineHeight: 1.2, margin: [0, 0, 0, 6] },
            ] : []),
            ...(description ? [
              { text: 'توضیحات کامل', bold: true, color: brandGreen, fontSize: 9, margin: [0, 3, 0, 2], keepWithNext: true },
              { text: description, fontSize: 9, color: '#334155', lineHeight: 1.25, margin: [0, 0, 0, 6] },
            ] : []),
            ...(socialPost ? [
              { text: 'متن انتشار', bold: true, color: brandGreen, fontSize: 9, margin: [0, 3, 0, 2], keepWithNext: true },
              { text: socialPost, fontSize: 8, color: '#475569', lineHeight: 1.2, margin: [0, 0, 0, 8] },
            ] : []),
            { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 530, y2: 0, lineWidth: 0.5, lineColor: '#DCE5DF' }], margin: [0, 4, 0, 2] },
          ];
        }),
        { text: 'یادداشت', style: 'section', keepWithNext: true },
        { text: reportText || 'این گزارش به‌صورت خودکار از داده‌های انتخاب‌شده در آرشیو بانک رسانه تهیه شده است. اطلاعات و دسته‌بندی‌ها مطابق داده‌های ثبت‌شده در زمان تهیه گزارش هستند.', fontSize: 8, color: '#475569' },
      ],
    };

    // Persian-digit mirror fix (see src/lib/pdf-rtl-digits.ts): fontkit
    // reverses Arabic-script runs and mirrors numbers like ۱۴۰۴ → ۴۰۴۱;
    // pre-reversing digit runs restores the correct visual order.
    const buffer = await pdfMake.createPdf(applyRtlDigitFixToDoc(docDefinition)).getBuffer();
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    return new NextResponse(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(bytes.byteLength),
        'Content-Disposition': `attachment; filename="bankresaneh-report-${Date.now()}.pdf"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('Binary PDF export error:', error);
    return NextResponse.json(
      { error: 'ساخت فایل PDF ناموفق بود', details: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
