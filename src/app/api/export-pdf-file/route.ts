import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_BRANDING } from '@/lib/branding';
import { gatePermission, getApiBaseForRequest } from '@/lib/server-auth';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Logo loading strategy: try the local filesystem first (works on Node /
// Electron / standalone builds where process.cwd()/public exists), then fall
// back to fetching the asset over HTTP from the deployed origin. The HTTP
// fallback is what makes the logos appear on Cloudflare Workers, where `fs`
// is unavailable and `process.cwd()/public` does not resolve to the bundled
// assets — the Worker serves /banke-rasane-logo.png etc. as static assets.
async function fetchStaticAssetAsDataUrl(request: NextRequest, assetPath: string): Promise<string> {
  // 1. Local filesystem (Node / Electron / standalone).
  try {
    const candidate = path.join(process.cwd(), 'public', assetPath);
    if (fs.existsSync(candidate)) {
      const buf = fs.readFileSync(candidate);
      const ext = path.extname(assetPath).slice(1).toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'webp' ? 'image/webp' : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    }
  } catch { /* not on a filesystem-backed runtime — fall through to HTTP */ }

  // 2. HTTP fetch from the deployed origin (Cloudflare Worker / Render / any
  //    deployment that serves /public as static assets).
  try {
    const origin = request.nextUrl.origin;
    const url = new URL('/' + assetPath.replace(/^\/+/, ''), origin).toString();
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
    if (response.ok) {
      const mime = (response.headers.get('content-type') || 'image/png').split(';')[0].trim();
      if (/^image\//i.test(mime) || mime === 'application/octet-stream') {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length) return `data:${mime};base64,${buf.toString('base64')}`;
      }
    }
  } catch { /* origin fetch failed — logo will be omitted */ }
  console.warn('[PDF] Logo asset not found via fs or origin fetch:', assetPath);
  return '';
}

function getClientLogoDataUrl(request: NextRequest): Promise<string> {
  return fetchStaticAssetAsDataUrl(request, path.basename(CLIENT_BRANDING.logoColorPath));
}

function getAppLogoDataUrl(request: NextRequest): Promise<string> {
  return fetchStaticAssetAsDataUrl(request, 'banke-rasane-logo.png');
}

type ShowRow = {
  num?: number;
  name?: string;
  category?: string;
  source?: string;
  size?: string;
  viewers?: string;
  style?: string;
  layout?: string;
  elements?: string;
  materials?: string;
  colors?: string;
  lighting?: string;
  summary?: string;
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
  images?: string[];
  programImages?: string[];
  imageSource?: string;
  isFilm?: boolean;
  decorIncluded?: boolean;
  programLogo?: string;
};

const text = (value: unknown, fallback = '—') =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export async function POST(request: NextRequest) {
  const gate = await gatePermission(request, 'export_reports');
  if (!gate.ok) {
    return NextResponse.json(
      { error: gate.status === 401 ? 'احراز هویت لازم است' : 'دسترسی غیرمجاز — نیاز به دسترسی گزارش‌گیری' },
      { status: gate.status },
    );
  }

  try {
    const body = await request.json();
    if (!Array.isArray(body.shows) || body.shows.length === 0) {
      return NextResponse.json({ error: 'هیچ برنامه‌ای برای گزارش انتخاب نشده است' }, { status: 400 });
    }
    if (body.shows.length > 5000) {
      return NextResponse.json({ error: 'حداکثر ۵۰۰۰ برنامه در هر گزارش قابل خروجی است' }, { status: 413 });
    }

    const shows = body.shows as ShowRow[];
    const apiBase = getApiBaseForRequest(request);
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
    const title = text(body.title, saved.title);
    const subtitle = text(body.subtitle, saved.subtitle);
    const organization = text(body.organization, saved.organization);
    // The default report text is editable by admin/manager via the Reports
    // settings panel (or directly in the export modal). It appears as the
    // closing note of the report.
    const reportText = text(body.reportText, saved.reportText);

    // Organization logo (uploaded by admin via Settings) — appears in the
    // header of every page and on the cover.
    let logoDataUrl = '';
    const logoResponse = await fetch(apiBase + '/api/settings/logo', {
      headers: { Authorization: authorization },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (logoResponse.ok) {
      const mime = logoResponse.headers.get('content-type') || 'image/png';
      const encoded = Buffer.from(await logoResponse.arrayBuffer()).toString('base64');
      logoDataUrl = `data:${mime};base64,${encoded}`;
    }
    const clientLogoDataUrl = await getClientLogoDataUrl(request);
    const appLogoDataUrl = await getAppLogoDataUrl(request);
    const categories = new Map<string, number>();
    for (const show of shows) {
      const category = text(show.category, 'سایر').replace(/^\d+\.\s*/, '');
      categories.set(category, (categories.get(category) || 0) + 1);
    }
    const categoryRows = [...categories.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => [category, count.toLocaleString('fa-IR'), (count / shows.length * 100).toFixed(1) + '٪']);

    // Add a small, real program image beside each row where the archive has one.
    // The image column is bounded for very large reports to keep PDF generation
    // predictable; all textual rows and metadata remain complete.
    const showImageMap = new Map<number, string>();
    const imageCandidates = shows.slice(0, 200);
    const galleryDataUrl = (show: ShowRow) =>
      [ ...(show.programImages || []), ...(show.images || []), show.programLogo || '' ]
        .reverse()
        .find((value) => typeof value === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(value));
    if (imageCandidates.some(show => !!galleryDataUrl(show) || !!show.imageSource)) {
      for (let offset = 0; offset < imageCandidates.length; offset += 6) {
        const batch = imageCandidates.slice(offset, offset + 6);
        await Promise.all(batch.map(async (show) => {
          if (!show.num) return;
          try {
            let imageDataUrl = '';
            const inlineImage = galleryDataUrl(show);
            if (inlineImage) {
              const mime = inlineImage.slice(5, inlineImage.indexOf(';')).toLowerCase();
              if (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png') {
                imageDataUrl = inlineImage;
              } else {
                const converted = await fetch(apiBase + '/api/image/convert-pdf', {
                  method: 'POST',
                  headers: { Authorization: authorization, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ dataUrl: inlineImage }),
                  cache: 'no-store',
                  signal: AbortSignal.timeout(15_000),
                });
                if (converted.ok) {
                  const payload = await converted.json();
                  if (typeof payload?.dataUrl === 'string' && /^data:image\/(?:jpeg|png);base64,/i.test(payload.dataUrl)) {
                    imageDataUrl = payload.dataUrl;
                  } else {
                    console.warn('[PDF] Image conversion returned no supported data URL', { showNum: show.num });
                  }
                } else {
                  const detail = await converted.clone().json().catch(() => ({}));
                  console.warn('[PDF] Image conversion failed', { showNum: show.num, status: converted.status, error: detail?.error || 'unknown' });
                }
              }
            }
            if (!imageDataUrl && show.imageSource) {
              const imageResponse = await fetch(apiBase + '/api/image/' + show.num + '?format=jpeg&v=' + encodeURIComponent(show.imageSource), {
                headers: { Authorization: authorization },
                cache: 'no-store',
                signal: AbortSignal.timeout(12_000),
              });
              if (imageResponse.ok && /^image\/jpeg$/i.test((imageResponse.headers.get('content-type') || '').split(';')[0].trim())) {
                const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
                if (imageBytes.length) imageDataUrl = 'data:image/jpeg;base64,' + imageBytes.toString('base64');
              }
            }
            if (imageDataUrl) {
              showImageMap.set(show.num, imageDataUrl);
            } else if (inlineImage || show.imageSource) {
              console.warn('[PDF] No embeddable image available for show', { showNum: show.num, hasInlineImage: !!inlineImage, hasImageSource: !!show.imageSource });
            }
          } catch {
            // A missing or invalid optional image must not prevent a report.
          }
        }));
      }
    }
    const imageLimitNote = shows.length > 200
      ? 'برای حفظ حجم و سرعت فایل، تصویر برنامه فقط برای ۲۰۰ ردیف نخست درج شده است؛ تمام اطلاعات متنی همه ردیف‌ها کامل است.'
      : '';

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

    const todayFa = new Date().toLocaleDateString('fa-IR');
    const brandGreen = '#075B3B';
    const lightGreen = '#E8F5EE';

    // ── Running header: both logos + report title on every page (except the
    //    cover, which has its own prominent logo block). In RTL the first
    //    column is rightmost: app logo (right) → title (center) → org logo
    //    (left). ──
    const headerColumns: any[] = [];
    if (appLogoDataUrl) headerColumns.push({ image: appLogoDataUrl, width: 22, alignment: 'right', margin: [0, 0, 0, 0] });
    headerColumns.push({
      width: '*',
      text: title,
      alignment: 'center',
      fontSize: 8,
      color: '#64748B',
      bold: true,
      margin: [0, 4, 0, 0],
    });
    if (logoDataUrl) headerColumns.push({ image: logoDataUrl, width: 22, alignment: 'left', margin: [0, 0, 0, 0] });
    else if (clientLogoDataUrl) headerColumns.push({ image: clientLogoDataUrl, width: 22, alignment: 'left', margin: [0, 0, 0, 0] });

    const docDefinition: any = {
      pageSize: 'A4',
      pageOrientation: 'landscape',
      pageMargins: [32, 52, 32, 48],
      rtl: true,
      info: {
        title,
        subject: subtitle,
        author: organization,
        creator: 'بانک رسانه',
      },
      defaultStyle: { fontSize: 9, alignment: 'right', lineHeight: 1.35 },
      styles: {
        coverTitle: { fontSize: 26, bold: true, color: brandGreen, alignment: 'center', margin: [0, 6, 0, 4] },
        coverSubtitle: { fontSize: 12, color: '#475569', alignment: 'center', margin: [0, 0, 0, 10] },
        title: { fontSize: 22, bold: true, color: brandGreen, alignment: 'center', margin: [0, 8, 0, 6] },
        subtitle: { fontSize: 11, color: '#475569', alignment: 'center', margin: [0, 0, 0, 12] },
        section: { fontSize: 14, bold: true, color: brandGreen, margin: [0, 16, 0, 8] },
        small: { fontSize: 8, color: '#64748B' },
      },
      header: (page: number) => {
        // The cover page (page 1) has its own full logo block; skip the
        // running header there to avoid duplication.
        if (page === 1) return null;
        return {
          margin: [32, 14, 32, 4],
          columns: headerColumns,
          columnGap: 8,
        };
      },
      footer: (page: number, pages: number) => {
        if (page === 1) return null;
        return {
          margin: [32, 0, 32, 14],
          columns: [
            { text: organization, fontSize: 8, color: '#64748B', alignment: 'right' },
            { text: CLIENT_BRANDING.organizationFa, fontSize: 8, color: '#64748B', alignment: 'center' },
            { text: `صفحه ${page.toLocaleString('fa-IR')} از ${pages.toLocaleString('fa-IR')}`, fontSize: 8, color: '#64748B', alignment: 'left' },
          ],
        };
      },
      content: [
        // ────────────────────────────────────────────────────────────────
        // COVER PAGE — professional first page with both logos, title,
        // organization, date and summary stats.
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
        // Organization logo — prominent, centered.
        ...(logoDataUrl ? [{ image: logoDataUrl, width: 90, alignment: 'center', margin: [0, 8, 0, 12] }] : []),
        // Report title + subtitle.
        { text: title, style: 'coverTitle' },
        { text: subtitle, style: 'coverSubtitle' },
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
              { text: `تعداد برنامه‌ها\n${shows.length.toLocaleString('fa-IR')}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
              { text: `تعداد ژانرها\n${categories.size.toLocaleString('fa-IR')}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
              { text: `تاریخ گزارش\n${todayFa}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
            ]],
          },
          layout: 'noBorders',
          margin: [0, 0, 0, 16],
        },
        // Organization identity line.
        {
          columns: [
            { text: CLIENT_BRANDING.organizationFa, alignment: 'right', fontSize: 9, color: '#334155' },
            ...(clientLogoDataUrl ? [{ image: clientLogoDataUrl, width: 30, alignment: 'left' }] : []),
          ],
          margin: [0, 0, 0, 8],
        },
        // Force the detailed content onto a fresh page.
        { text: '', pageBreak: 'after' },

        // ────────────────────────────────────────────────────────────────
        // BODY — genre distribution + detailed program list.
        // ────────────────────────────────────────────────────────────────
        { text: 'توزیع برنامه‌ها بر اساس ژانر', style: 'section' },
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
        },
        { text: 'فهرست تفصیلی برنامه‌ها', style: 'section', pageBreak: 'before' },
        {
          table: {
            headerRows: 1,
            widths: [28, 48, 108, 78, 140, '*'],
            dontBreakRows: false,
            body: [
              [
                { text: 'ردیف', bold: true, color: '#FFFFFF', fillColor: brandGreen, alignment: 'center' },
                { text: 'تصویر', bold: true, color: '#FFFFFF', fillColor: brandGreen, alignment: 'center' },
                { text: 'نام برنامه', bold: true, color: '#FFFFFF', fillColor: brandGreen },
                { text: 'دسته‌بندی', bold: true, color: '#FFFFFF', fillColor: brandGreen },
                { text: 'مشخصات', bold: true, color: '#FFFFFF', fillColor: brandGreen },
                { text: 'توضیحات', bold: true, color: '#FFFFFF', fillColor: brandGreen },
              ],
              ...shows.map((show, index) => [
                (index + 1).toLocaleString('fa-IR'),
                showImageMap.get(show.num || -1)
                  ? { image: showImageMap.get(show.num || -1), fit: [40, 40], alignment: 'center' }
                  : { text: '—', alignment: 'center', color: '#94A3B8' },
                text(show.name),
                text(show.category),
                [
                  `کشور: ${text(show.country)}`,
                  `منبع: ${text(show.source)}`,
                  `اندازه: ${text(show.size)}`,
                  `سبک: ${text(show.style)}`,
                  `تماشاگر: ${text(show.viewers)}`,
                  `جلوه‌ها: ${text(show.effects)}`,
                  `چیدمان: ${text(show.layout)}`,
                  `نور: ${text(show.lighting)}`,
                  `عناصر: ${text(show.elements)}`,
                  `مصالح: ${text(show.materials)}`,
                  `رنگ: ${text(show.colors)}`,
                  `ظرفیت بهره‌برداری: ${text(show.operationalCapacity)}`,
                  `برچسب‌ها: ${text((show.tags || []).join('، '))}`,
                  `ویدئوها: ${text((show.videos || []).join('، '))}`,
                  `یوتیوب: ${text(show.youtube)}`,
                  `IMDb: ${text(show.imdb)}`,
                  `ویکی‌پدیا: ${text(show.wikipedia)}`,
                  `متن انتشار: ${text(show.socialPost)}`,
                  `فیلم: ${show.isFilm ? 'بله' : 'خیر'}`,
                  `در ژانر دکور: ${show.decorIncluded === undefined ? 'نامشخص' : show.decorIncluded ? 'بله' : 'خیر'}`,
                ].join('\n'),
                [show.summary, show.descriptionFa].filter((value) => typeof value === 'string' && value.trim()).join('\n\n') || '—',
              ]),
            ],
          },
          layout: {
            fillColor: (rowIndex: number) => rowIndex > 0 && rowIndex % 2 === 0 ? '#F8FAFC' : null,
            hLineColor: () => '#DCE5DF',
            vLineColor: () => '#E8EEE9',
            paddingLeft: () => 5,
            paddingRight: () => 5,
            paddingTop: () => 4,
            paddingBottom: () => 4,
          },
        },
        ...(imageLimitNote ? [{ text: imageLimitNote, fontSize: 7, color: '#64748B', margin: [0, 4, 0, 4] }] : []),
        // Closing note — the editable default report text.
        { text: 'یادداشت', style: 'section' },
        { text: reportText || 'این گزارش به‌صورت خودکار از داده‌های انتخاب‌شده در آرشیو بانک رسانه تهیه شده است. اطلاعات و دسته‌بندی‌ها مطابق داده‌های ثبت‌شده در زمان تهیه گزارش هستند.', fontSize: 8, color: '#475569' },
      ],
    };

    const buffer = await pdfMake.createPdf(docDefinition).getBuffer();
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
