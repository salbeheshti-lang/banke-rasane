import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_BRANDING } from '@/lib/branding';
import { gatePermission, getApiBaseForRequest, getConfiguredApiBase } from '@/lib/server-auth';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { resolveReportDate, formatJalaliFull } from '@/lib/jalali-date';
import { faDigits, faNum, fixZwnj, normalizePersianDisplay } from '@/lib/persian-text';
import { applyRtlDigitFixToDoc } from '@/lib/pdf-rtl-digits';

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
  imageSource?: string;
  isFilm?: boolean;
  decorIncluded?: boolean;
};

const text = (value: unknown, fallback = '—') =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export async function POST(request: NextRequest) {
  const gate = await gatePermission(request, 'export_reports');
  if (!gate.ok) {
    return NextResponse.json(
      { error: gate.status === 401 ? 'احراز هویت لازم است' : gate.status === 503 ? 'سرویس احراز هویت موقتاً در دسترس نیست؛ چند لحظه بعد دوباره تلاش کنید' : 'دسترسی غیرمجاز — نیاز به دسترسی گزارش‌گیری' },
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

    // Cloudflare Workers FREE plan aborts pdfmake generation with
    // "Worker exceeded resource limits" (the PDF build costs 1-2s of CPU vs
    // the 10ms free-plan allowance). Tell the UI to generate the report in
    // the BROWSER instead (src/lib/pdf-client.ts — same doc definition,
    // unlimited client CPU). Node runtimes (Electron/standalone) keep
    // serving the PDF from this route.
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
    // session; a disallowed client-selected origin falls back to the
    // configured backend instead of hard-failing the report.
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
    const clientLogoDataUrl = getClientLogoDataUrl();
    const appLogoDataUrl = getAppLogoDataUrl();
    const categories = new Map<string, number>();
    for (const show of shows) {
      const category = text(show.category, 'سایر').replace(/^\d+\.\s*/, '');
      categories.set(category, (categories.get(category) || 0) + 1);
    }
    const categoryRows = [...categories.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => [category, faNum(count), faPercent(count / shows.length)]);

    // Add a small, real program image beside each row where the archive has one.
    // The image column is bounded for very large reports to keep PDF generation
    // predictable; all textual rows and metadata remain complete.
    const showImageMap = new Map<number, string>();
    const imageCandidates = shows.slice(0, 24);
    if (imageCandidates.some(show => (show.images || []).some(image => image.startsWith('data:image/')) || !!show.imageSource)) {
      for (let offset = 0; offset < imageCandidates.length; offset += 6) {
        const batch = imageCandidates.slice(offset, offset + 6);
        await Promise.all(batch.map(async (show) => {
          if (!show.num) return;
          try {
            let imageDataUrl = '';
            const inlineImage = (show.images || []).find(image => /^data:image\/(?:jpeg|png);base64,/i.test(image));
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
            { text: `صفحه ${faDigits(page)} از ${faDigits(pages)}`, fontSize: 8, color: '#64748B', alignment: 'left' },
          ],
        };
      },
      content: [
        // ────────────────────────────────────────────────────────────────
        // DEDICATED COVER PAGE (جلد) — the report now opens with a real
        // full-page cover that carries ONLY the two logos (main app logo +
        // organization logo), the report title/subtitle and the preparation
        // date. The running header/footer are skipped here (see
        // header()/footer() above) so the cover reads like a printed jacket;
        // the original opening structure follows on the next page untouched.
        // ────────────────────────────────────────────────────────────────
        {
          stack: [
            { text: 'گزارش رسمی آرشیو برنامه‌ها', fontSize: 9, color: '#64748B', alignment: 'center', margin: [0, 6, 0, 0], characterSpacing: 2 },
            // Main application logo — prominent, centered. `fit` bounds keep
            // the whole cover inside ONE page for any logo aspect ratio.
            ...(appLogoDataUrl ? [{ image: appLogoDataUrl, fit: [112, 56], alignment: 'center', margin: [0, 8, 0, 0] }] : []),
            { text: 'بانک رسانه', fontSize: 22, bold: true, color: brandGreen, alignment: 'center', margin: [0, 4, 0, 12] },
            // Thin decorative divider.
            {
              table: { widths: ['*'], body: [[{ text: '', fillColor: brandGreen, margin: [0, 1.2, 0, 1.2] }]] },
              layout: 'noBorders',
              margin: [130, 0, 130, 14],
            },
            // Organization logo (uploaded by admin) — prominent, centered.
            ...(logoDataUrl ? [{ image: logoDataUrl, fit: [60, 60], alignment: 'center', margin: [0, 0, 0, 6] }] : []),
            ...(logoDataUrl ? [] : (clientLogoDataUrl ? [{ image: clientLogoDataUrl, fit: [60, 60], alignment: 'center', margin: [0, 0, 0, 6] }] : [])),
            // Organization name + preparation date on one line keeps the
            // entire cover safely inside a single page for any logo shape.
            {
              text: [
                { text: organization, bold: true, color: '#334155' },
                { text: '   |   تاریخ تهیه: ', color: '#475569' },
                { text: todayFa, color: '#475569' },
              ],
              fontSize: 11, alignment: 'center', margin: [0, 2, 0, 10],
            },
            { text: title, style: 'coverTitle' },
            { text: subtitle, style: 'coverSubtitle' },
          ],
          pageBreak: 'after',
        },
        // ────────────────────────────────────────────────────────────────
        // REPORT INFO PAGE — the original opening structure kept intact:
        // brand band, organization logo, title, summary stats and identity
        // line, followed by the detailed body.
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
              { text: `تعداد برنامه‌ها\n${faNum(shows.length)}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
              { text: `تعداد ژانرها\n${faNum(categories.size)}`, alignment: 'center', bold: true, fontSize: 12, fillColor: lightGreen, margin: [0, 8, 0, 8] },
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

        // ────────────────────────────────────────────────────────────────
        // BODY — genre distribution + detailed program list. `before` break
        // starts the body on a fresh page without leaving a blank page when
        // the info page happens to end exactly at a page boundary.
        // ────────────────────────────────────────────────────────────────
        { text: 'توزیع برنامه‌ها بر اساس ژانر', style: 'section', pageBreak: 'before' },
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
                faDigits(index + 1),
                showImageMap.get(show.num || -1)
                  ? { image: showImageMap.get(show.num || -1), fit: [40, 40], alignment: 'center' }
                  : { text: '—', alignment: 'center', color: '#94A3B8' },
                fixZwnj(text(show.name)),
                fixZwnj(text(show.category)),
                [
                  `کشور: ${normalizePersianDisplay(text(show.country))}`,
                  `منبع: ${text(show.source)}`,
                  `اندازه: ${normalizePersianDisplay(text(show.size))}`,
                  `سبک: ${normalizePersianDisplay(text(show.style))}`,
                  `تماشاگر: ${normalizePersianDisplay(text(show.viewers))}`,
                  `جلوه‌ها: ${normalizePersianDisplay(text(show.effects))}`,
                  `چیدمان: ${normalizePersianDisplay(text(show.layout))}`,
                  `نور: ${normalizePersianDisplay(text(show.lighting))}`,
                  `عناصر: ${normalizePersianDisplay(text(show.elements))}`,
                  `مصالح: ${normalizePersianDisplay(text(show.materials))}`,
                  `رنگ: ${normalizePersianDisplay(text(show.colors))}`,
                  `ظرفیت بهره‌برداری: ${normalizePersianDisplay(text(show.operationalCapacity))}`,
                  `برچسب‌ها: ${text((show.tags || []).join('، '))}`,
                  `ویدئوها: ${text((show.videos || []).join('، '))}`,
                  `یوتیوب: ${text(show.youtube)}`,
                  `IMDb: ${text(show.imdb)}`,
                  `ویکی‌پدیا: ${text(show.wikipedia)}`,
                  `متن انتشار: ${normalizePersianDisplay(text(show.socialPost))}`,
                  `فیلم: ${show.isFilm ? 'بله' : 'خیر'}`,
                  `در ژانر دکور: ${show.decorIncluded === undefined ? 'نامشخص' : show.decorIncluded ? 'بله' : 'خیر'}`,
                ].join('\n'),
                [normalizePersianDisplay(show.summary || ''), normalizePersianDisplay(show.descriptionFa || '')].filter((value) => value.trim()).join('\n\n') || '—',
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
