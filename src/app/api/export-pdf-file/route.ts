import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_BRANDING } from '@/lib/branding';
import { gatePermission, getApiBaseForRequest } from '@/lib/server-auth';

export const runtime = 'nodejs';
export const maxDuration = 60;

function getClientLogoDataUrl(): string {
  const fileName = path.basename(CLIENT_BRANDING.logoColorPath);
  const candidate = path.join(process.cwd(), 'public', fileName);
  try {
    if (fs.existsSync(candidate)) return `data:image/png;base64,${fs.readFileSync(candidate).toString('base64')}`;
  } catch { /* The report can still be generated without optional client branding. */ }
  console.warn('[PDF] Client logo not found in packaged public paths');
  return '';
}

function getAppLogoDataUrl(): string {
  const candidate = path.join(process.cwd(), 'public', 'banke-rasane-logo.png');
  try {
    if (fs.existsSync(candidate)) return `data:image/png;base64,${fs.readFileSync(candidate).toString('base64')}`;
  } catch { /* The report can still be generated without the optional app logo. */ }
  console.warn('[PDF] BankResaneh app logo not found in packaged public paths');
  return '';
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
  programLogo?: string;
  imageSource?: string;
  isFilm?: boolean;
  decorIncluded?: boolean;
};

const text = (value: unknown, fallback = '—') =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export async function POST(request: NextRequest) {
  const gate = await gatePermission(request, 'export_reports');
  if (!gate.ok) {
    const response = NextResponse.json(
      { error: gate.status === 401 ? 'احراز هویت لازم است' : gate.status === 503 ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید' : 'دسترسی غیرمجاز — نیاز به دسترسی گزارش‌گیری' },
      { status: gate.status },
    );
    // Temporary, opt-in diagnostics for live preview acceptance only. Never
    // expose tokens; report only header presence, selected API origin and the
    // safe reason/status returned by the auth gate.
    if (request.headers.get('x-bankresaneh-debug-auth') === '1') {
      const apiBase = getApiBaseForRequest(request);
      response.headers.set('X-BankResaneh-Auth-Debug', JSON.stringify({
        reason: gate.reason,
        detail: gate.debug || 'none',
        authorizationPresent: Boolean(request.headers.get('Authorization')),
        apiOrigin: apiBase ? new URL(apiBase).origin : 'unresolved',
        requestOrigin: request.nextUrl.origin,
      }));
    }
    return response;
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
      const mime = (logoResponse.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const bytes = Buffer.from(await logoResponse.arrayBuffer());
      // Do not wrap an empty response or JSON error payload as an image. Fall
      // back to the packaged official organization logo in that case.
      if (/^image\/(?:png|jpe?g|webp|gif)$/i.test(mime) && bytes.length > 0) {
        logoDataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
      } else {
        console.warn('[PDF] Saved organization logo endpoint returned no usable image; using packaged branding fallback');
      }
    }
    const clientLogoDataUrl = getClientLogoDataUrl();
    const appLogoDataUrl = getAppLogoDataUrl();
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
    const showLogoMap = new Map<number, string>();
    const imageCandidates = shows.slice(0, 24);
    if (imageCandidates.some(show =>
      !!show.programLogo ||
      (show.programImages || []).some(image => /^data:image\/(?:jpeg|png);base64,/i.test(image)) ||
      (show.images || []).some(image => /^data:image\/(?:jpeg|png);base64,/i.test(image)) ||
      !!show.imageSource
    )) {
      for (let offset = 0; offset < imageCandidates.length; offset += 6) {
        const batch = imageCandidates.slice(offset, offset + 6);
        await Promise.all(batch.map(async (show) => {
          if (!show.num) return;
          try {
            const logo = typeof show.programLogo === 'string' && /^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(show.programLogo)
              ? show.programLogo
              : '';
            if (logo) showLogoMap.set(show.num, logo);

            let imageDataUrl = '';
            const artworkCandidates = [
              ...(Array.isArray(show.programImages) ? show.programImages : []),
              ...(Array.isArray(show.images) ? show.images : []),
            ];
            const inlineImage = artworkCandidates.find(image =>
              typeof image === 'string' && /^data:image\/(?:jpeg|png);base64,/i.test(image)
            );
            if (inlineImage) imageDataUrl = inlineImage;
            if (!imageDataUrl && show.imageSource) {
              const imageResponse = await fetch(apiBase + '/api/image/' + show.num + '?v=' + encodeURIComponent(show.imageSource), {
                headers: { Authorization: authorization },
                cache: 'no-store',
                signal: AbortSignal.timeout(12_000),
              });
              if (imageResponse.ok) {
                const mime = (imageResponse.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
                if (/^image\/(?:jpeg|png)$/i.test(mime)) {
                  const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
                  if (imageBytes.length) imageDataUrl = 'data:' + mime + ';base64,' + imageBytes.toString('base64');
                }
              }
            }
            if (imageDataUrl) showImageMap.set(show.num, imageDataUrl);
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

    // Repeat the first selected programme's artwork and the organization logo
    // in the running header on every content page. The app logo remains on cover.
    const firstProgramArtwork = shows[0]?.num ? showImageMap.get(shows[0].num) || '' : '';
    const firstProgramLogo = shows[0]?.num
      ? showLogoMap.get(shows[0].num) || firstProgramArtwork
      : firstProgramArtwork;
    const organizationLogoDataUrl = logoDataUrl || clientLogoDataUrl;
    const headerColumns: any[] = [];
    if (firstProgramLogo) headerColumns.push({ image: firstProgramLogo, fit: [30, 30], alignment: 'right', margin: [0, 0, 0, 0] });
    headerColumns.push({
      width: '*',
      text: title,
      alignment: 'center',
      fontSize: 8,
      color: '#64748B',
      bold: true,
      margin: [0, 4, 0, 0],
    });
    if (organizationLogoDataUrl) headerColumns.push({ image: organizationLogoDataUrl, fit: [30, 30], alignment: 'left', margin: [0, 0, 0, 0] });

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
        // Programme artwork + organization logo — both prominent on the cover.
        ...((firstProgramLogo || organizationLogoDataUrl) ? [{
          columns: [
            ...(firstProgramLogo ? [{ image: firstProgramLogo, fit: [118, 118], alignment: 'right' }] : []),
            { width: '*', text: CLIENT_BRANDING.organizationFa, alignment: 'center', bold: true, fontSize: 11, color: brandGreen, margin: [0, 42, 0, 0] },
            ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, fit: [118, 118], alignment: 'left' }] : []),
          ],
          columnGap: 18,
          margin: [0, 8, 0, 16],
        }] : []),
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

    // pdfmake 0.3 returns a Promise, while older builds of the RTL fork
    // require a callback. Support both APIs: call without arguments first,
    // then use the legacy callback only when the installed build explicitly
    // reports that a callback is required.
    const pdfDocument = pdfMake.createPdf(docDefinition);
    let buffer: Uint8Array;
    try {
      const generated = pdfDocument.getBuffer();
      buffer = generated && typeof generated.then === 'function'
        ? await generated
        : generated;
      if (!buffer || buffer.byteLength === 0) {
        throw new Error('pdfmake returned an empty PDF buffer');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/callback argument|needs a callback/i.test(message)) throw error;
      buffer = await new Promise<Uint8Array>((resolve, reject) => {
        try {
          pdfDocument.getBuffer((value: Uint8Array) => {
            if (!value || value.byteLength === 0) {
              reject(new Error('pdfmake returned an empty PDF buffer'));
              return;
            }
            resolve(value);
          });
        } catch (callbackError) {
          reject(callbackError);
        }
      });
    }
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    // Use a standalone ArrayBuffer to satisfy the Fetch BodyInit type and
    // avoid leaking a larger backing buffer into the HTTP response.
    const responseBody = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(responseBody).set(bytes);
    return new NextResponse(responseBody, {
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
