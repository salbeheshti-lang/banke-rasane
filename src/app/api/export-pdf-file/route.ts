import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_BRANDING } from '@/lib/branding';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { gatePermission, getApiBaseForRequest } from '@/lib/server-auth';

export const runtime = 'nodejs';
export const maxDuration = 60;

async function getPublicAssetDataUrl(request: NextRequest, publicPath: string): Promise<string> {
  const normalizedPath = publicPath.startsWith('/') ? publicPath : '/' + publicPath;

  // Cloudflare Workers do not expose the repository's public directory as a
  // normal filesystem. Read the exact deployed asset through OpenNext's
  // Workers Static Assets binding instead.
  try {
    const context = getCloudflareContext();
    const assets = (context.env as unknown as {
      ASSETS?: { fetch: (request: Request) => Promise<Response> };
    }).ASSETS;
    if (assets?.fetch) {
      const response = await assets.fetch(new Request(new URL(normalizedPath, request.url)));
      if (response.ok) {
        const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (/^image\/(?:png|jpeg|webp|gif)$/i.test(mime)) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (bytes.length > 0) return `data:${mime};base64,${bytes.toString('base64')}`;
        }
      }
    }
  } catch (error) {
    // Expected outside a Worker (for example Render, Electron, or local Node).
    console.warn('[PDF] Cloudflare asset binding unavailable; trying packaged file:', String(error).slice(0, 180));
  }

  // Keep the existing Node.js/Electron path working.
  const candidate = path.join(process.cwd(), 'public', path.basename(normalizedPath));
  try {
    if (fs.existsSync(candidate)) {
      const bytes = fs.readFileSync(candidate);
      if (bytes.length > 0) return `data:image/png;base64,${bytes.toString('base64')}`;
    }
  } catch {
    // The report can still be generated if an optional logo is unavailable.
  }
  console.warn('[PDF] Public logo asset could not be loaded:', normalizedPath);
  return '';
}

async function getClientLogoDataUrl(request: NextRequest): Promise<string> {
  return getPublicAssetDataUrl(request, CLIENT_BRANDING.logoColorPath);
}

async function getAppLogoDataUrl(request: NextRequest): Promise<string> {
  return getPublicAssetDataUrl(request, '/banke-rasane-logo.png');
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
  isFilm?: boolean;
  decorIncluded?: boolean;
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
    let logoDataUrl = '';
    const logoResponse = await fetch(apiBase + '/api/settings/logo', {
      headers: { Authorization: authorization },
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (logoResponse.ok) {
      const mime = (logoResponse.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (/^image\/(?:png|jpe?g|webp|gif)$/i.test(mime)) {
        const bytes = Buffer.from(await logoResponse.arrayBuffer());
        if (bytes.length > 0) logoDataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
      }
    }
    const [clientLogoDataUrl, appLogoDataUrl] = await Promise.all([
      getClientLogoDataUrl(request),
      getAppLogoDataUrl(request),
    ]);
    const organizationLogoDataUrl = logoDataUrl || clientLogoDataUrl;
    const categories = new Map<string, number>();
    for (const show of shows) {
      const category = text(show.category, 'سایر').replace(/^\d+\.\s*/, '');
      categories.set(category, (categories.get(category) || 0) + 1);
    }
    const categoryRows = [...categories.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => [category, count.toLocaleString('fa-IR'), (count / shows.length * 100).toFixed(1) + '٪']);

    // Fixed template branding only: programme posters and gallery photos are excluded.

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
    const docDefinition: any = {
      pageSize: 'A4',
      pageOrientation: 'landscape',
      pageMargins: [32, 60, 32, 48],
      rtl: true,
      info: {
        title,
        subject: subtitle,
        author: organization,
        creator: 'بانک رسانه',
      },
      defaultStyle: { fontSize: 9, alignment: 'right', lineHeight: 1.35 },
      styles: {
        title: { fontSize: 22, bold: true, color: '#075B3B', alignment: 'center', margin: [0, 8, 0, 6] },
        subtitle: { fontSize: 11, color: '#475569', alignment: 'center', margin: [0, 0, 0, 12] },
        section: { fontSize: 14, bold: true, color: '#075B3B', margin: [0, 16, 0, 8] },
        small: { fontSize: 8, color: '#64748B' },
      },
      header: (_page: number) => ({
        margin: [32, 14, 32, 4],
        columns: [
          ...(appLogoDataUrl ? [{ image: appLogoDataUrl, fit: [24, 24], alignment: 'right' }] : []),
          { width: '*', text: 'بانک رسانه', color: '#075B3B', bold: true, fontSize: 10, alignment: 'right', margin: [0, 5, 0, 0] },
          { width: '*', text: 'گزارش آرشیو برنامه‌های تلویزیونی', color: '#64748B', fontSize: 8, alignment: 'left', margin: [0, 6, 0, 0] },
          ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, fit: [24, 24], alignment: 'left' }] : []),
        ],
        columnGap: 8,
      }),
      footer: (page: number, pages: number) => ({
        margin: [32, 0, 32, 16],
        columns: [
          { text: organization, fontSize: 8, color: '#64748B', alignment: 'right' },
          { text: CLIENT_BRANDING.organizationFa, fontSize: 8, color: '#64748B', alignment: 'center' },
          ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, width: 18, alignment: 'center', margin: [0, -3, 0, 0] }] : []),
          { text: `صفحه ${page.toLocaleString('fa-IR')} از ${pages.toLocaleString('fa-IR')}`, fontSize: 8, color: '#64748B', alignment: 'left' },
        ],
      }),
      content: [
        {
          columns: [
            ...(appLogoDataUrl ? [{ image: appLogoDataUrl, width: 48, alignment: 'right', margin: [0, 4, 0, 0] }] : []),
            {
              width: '*',
              stack: [
                ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, width: 60, alignment: 'center', margin: [0, 0, 0, 4] }] : []),
                { text: title, style: 'title', alignment: 'center' },
                { text: subtitle, style: 'subtitle', alignment: 'center' },
              ],
            },
          ],
          columnGap: 12,
          margin: [0, 0, 0, 10],
        },
        {
          columns: [
            { text: [{ text: 'تهیه‌کننده: ', bold: true }, organization], alignment: 'right' },
            { text: [{ text: 'تاریخ تهیه: ', bold: true }, new Date().toLocaleDateString('fa-IR')], alignment: 'left' },
          ],
          margin: [0, 0, 0, 10],
        },
        {
          columns: [
            { text: CLIENT_BRANDING.organizationFa, alignment: 'right', fontSize: 9, color: '#334155' },
            ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, width: 30, alignment: 'left' }] : []),
          ],
          margin: [0, 0, 0, 18],
        },
        { text: 'خلاصه اجرایی', style: 'section' },
        {
          table: {
            widths: ['*', '*', '*'],
            body: [[
              { text: `تعداد برنامه‌ها\n${shows.length.toLocaleString('fa-IR')}`, alignment: 'center', bold: true, fillColor: '#E8F5EE' },
              { text: `تعداد ژانرها\n${categories.size.toLocaleString('fa-IR')}`, alignment: 'center', bold: true, fillColor: '#E8F5EE' },
              { text: `تاریخ گزارش\n${new Date().toLocaleDateString('fa-IR')}`, alignment: 'center', bold: true, fillColor: '#E8F5EE' },
            ]],
          },
          layout: 'noBorders',
          margin: [0, 0, 0, 10],
        },
        { text: 'توزیع برنامه‌ها بر اساس ژانر', style: 'section' },
        {
          table: {
            headerRows: 1,
            widths: ['*', 90, 90],
            body: [
              [
                { text: 'دسته‌بندی', bold: true, color: '#FFFFFF', fillColor: '#075B3B' },
                { text: 'تعداد', bold: true, color: '#FFFFFF', fillColor: '#075B3B', alignment: 'center' },
                { text: 'سهم از کل', bold: true, color: '#FFFFFF', fillColor: '#075B3B', alignment: 'center' },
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
            widths: [32, 120, 88, 150, '*'],
            dontBreakRows: false,
            body: [
              [
                { text: 'ردیف', bold: true, color: '#FFFFFF', fillColor: '#075B3B', alignment: 'center' },
                { text: 'نام برنامه', bold: true, color: '#FFFFFF', fillColor: '#075B3B' },
                { text: 'دسته‌بندی', bold: true, color: '#FFFFFF', fillColor: '#075B3B' },
                { text: 'مشخصات', bold: true, color: '#FFFFFF', fillColor: '#075B3B' },
                { text: 'توضیحات', bold: true, color: '#FFFFFF', fillColor: '#075B3B' },
              ],
              ...shows.map((show, index) => [
                (index + 1).toLocaleString('fa-IR'),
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
        { text: 'یادداشت', style: 'section' },
        { text: text(saved.reportText, 'این گزارش به‌صورت خودکار از داده‌های انتخاب‌شده در آرشیو بانک رسانه تهیه شده است. اطلاعات و دسته‌بندی‌ها مطابق داده‌های ثبت‌شده در زمان تهیه گزارش هستند.'), fontSize: 8, color: '#475569' },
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
