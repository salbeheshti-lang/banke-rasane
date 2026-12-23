'use client';

// Client-side PDF report generator (بانک رسانه).
//
// WHY: pdfmake-RTL PDF generation costs 1-2 SECONDS of CPU, which is far
// beyond the Cloudflare Workers FREE plan limit (the Worker aborts with
// "exceeded resource limits"). The browser has no such limit, and the exact
// same code runs inside the Electron desktop app, so the export modal
// generates the report client-side whenever the server reports the
// `client` pdf-mode. Node deployments keep serving the server route.
//
// The doc definition below mirrors src/app/api/export-pdf-file/route.ts
// (portrait A4, dedicated fully-centered cover). Keep the two in sync.
//
// A deliberate integration hook is exposed as
// window.__bankresanehGeneratePdfReport so acceptance tests and power users
// can produce the exact same file the UI produces.

import type { NextRequest } from 'next/server';
import { resolveReportDate, formatJalaliFull } from './jalali-date';
import { faDigits, faNum, fixZwnj, normalizePersianDisplay } from './persian-text';
import { cleanReportCategory } from './report-category';
import { applyRtlDigitFixToDoc } from './pdf-rtl-digits';
import { buildPersianReportPublicationText } from './report-publication-text';

export interface PdfShowRow {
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
  images?: string[];
  imageSource?: string;
  isFilm?: boolean;
  decorIncluded?: boolean;
}

export interface ReportPdfPayload {
  shows: PdfShowRow[];
  title: string;
  subtitle: string;
  organization: string;
  reportText: string;
  appLogoDataUrl: string;
  organizationLogoDataUrl: string;
  /** Report date chosen in the export modal (Jalali). Falls back to today in Tehran. */
  reportDate?: { jy: number; jm: number; jd: number };
}

const CLIENT_ORGANIZATION_FA = 'مانیتورینگ مرکز طرح و برنامه سیما';

const text = (value: unknown, fallback = '—') =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

// Persian, Arabic-Indic and Latin numbering are all used in imported genres.
function cleanCategory(value: unknown): string {
  return cleanReportCategory(text(value, 'سایر'), 'سایر');
}

function base64ToUint8(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Build the full pdfmake document definition (shared with the server route). */
export function buildReportDocDefinition(p: ReportPdfPayload): Record<string, unknown> {
  const shows = p.shows;
  const title = p.title;
  const subtitle = p.subtitle;
  const organization = p.organization;
  const appLogoDataUrl = p.appLogoDataUrl;
  const organizationLogoDataUrl = p.organizationLogoDataUrl;
  const clientLogoDataUrl = organizationLogoDataUrl;
  const validLogo = (value: string) => /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(value);
  if (!validLogo(appLogoDataUrl) || !validLogo(organizationLogoDataUrl)) {
    throw new Error('هر دو لوگوی رسمی بانک رسانه و سازمان برای تولید PDF لازم هستند.');
  }

  // Report date — pure-JS Jalali conversion (never trust the runtime's
  // fa-IR calendar data: bundled Bun/Node builds with stripped ICU silently
  // return a Gregorian date). resolveReportDate also honours the date picked
  // in the export modal.
  const todayFa = formatJalaliFull(resolveReportDate(p.reportDate));
  const faPercent = (ratio: number) => faDigits((ratio * 100).toFixed(1)).replace('.', '٫') + '٪';
  const brandGreen = '#075B3B';
  const lightGreen = '#E8F5EE';

  const categories = new Map<string, number>();
  for (const show of shows) {
    const category = cleanCategory(show.category);
    categories.set(category, (categories.get(category) || 0) + 1);
  }
  const categoryRows = [...categories.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([category, count]) => [category, faNum(count), faPercent(count / shows.length)]);

  // ── Running header on EVERY page except the dedicated cover.
  const headerColumns: any[] = [];
  if (appLogoDataUrl) headerColumns.push({ width: 36, stack: [{ image: appLogoDataUrl, fit: [28, 22], alignment: 'center' }], alignment: 'center', margin: [0, 0, 0, 0] });
  headerColumns.push({
    width: '*',
    stack: [
      { text: title, alignment: 'center', fontSize: 8, color: '#075B3B', bold: true },
      { text: CLIENT_ORGANIZATION_FA, alignment: 'center', fontSize: 6.5, color: '#64748B', margin: [0, 2, 0, 0] },
    ],
    margin: [0, 1, 0, 0],
  });
  if (organizationLogoDataUrl) headerColumns.push({ width: 36, stack: [{ image: organizationLogoDataUrl, fit: [28, 22], alignment: 'center' }], alignment: 'center', margin: [0, 0, 0, 0] });

  return {
    pageSize: 'A4',
    pageOrientation: 'portrait',
    pageMargins: [32, 58, 32, 48],
    rtl: true,
    info: { title, subject: subtitle, author: organization, creator: 'بانک رسانه' },
    defaultStyle: { fontSize: 9, alignment: 'right', lineHeight: 1.18 },
    styles: {
      section: { fontSize: 14, bold: true, color: brandGreen, margin: [0, 16, 0, 8] },
      small: { fontSize: 8, color: '#64748B' },
    },
    // Keep both official logos in the running header on EVERY page,
    // including the cover; the cover also carries the larger logo lockup.
    header: () => ({ margin: [32, 8, 32, 4], columns: headerColumns, columnGap: 10 }),
    footer: (page: number, pages: number) => {
      if (page === 1) return null;
      return {
        margin: [32, 0, 32, 14],
        columns: [
          { text: organization, fontSize: 8, color: '#64748B', alignment: 'right' },
          { text: CLIENT_ORGANIZATION_FA, fontSize: 8, color: '#64748B', alignment: 'center' },
          { text: `صفحه ${faDigits(page)} از ${faDigits(pages)}`, fontSize: 8, color: '#64748B', alignment: 'left' },
        ],
      };
    },
    content: [
      // ── DEDICATED COVER — everything centered (safe pdfmake-rtl constructs).
      {
        stack: [
          { text: 'گزارش رسمی آرشیو برنامه‌ها', fontSize: 9, color: '#64748B', alignment: 'center', margin: [0, 40, 0, 0], characterSpacing: 2 },
          ...(appLogoDataUrl ? [{ image: appLogoDataUrl, fit: [120, 80], alignment: 'center', margin: [0, 26, 0, 0] }] : []),
          { text: 'بانک رسانه', fontSize: 24, bold: true, color: brandGreen, alignment: 'center', margin: [0, 10, 0, 30] },
          {
            table: { widths: ['*'], body: [[{ text: '', fillColor: brandGreen, margin: [0, 1.2, 0, 1.2] }]] },
            layout: 'noBorders',
            margin: [110, 0, 110, 34],
          },
          ...(organizationLogoDataUrl ? [{ image: organizationLogoDataUrl, fit: [120, 80], alignment: 'center', margin: [0, 0, 0, 12] }] : []),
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
      // ── REPORT INFO PAGE — the original opening structure.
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
      ...((appLogoDataUrl || organizationLogoDataUrl) ? [{
        columns: [
          ...(appLogoDataUrl ? [{ width: '*', stack: [{ image: appLogoDataUrl, fit: [72, 44], alignment: 'center' }], alignment: 'center' }] : []),
          ...(organizationLogoDataUrl ? [{ width: '*', stack: [{ image: organizationLogoDataUrl, fit: [72, 44], alignment: 'center' }], alignment: 'center' }] : []),
        ],
        columnGap: 24,
        alignment: 'center',
        margin: [0, 8, 0, 12],
      }] : []),
      { text: title, fontSize: 20, bold: true, color: brandGreen, alignment: 'center', margin: [0, 6, 0, 4] },
      { text: subtitle, fontSize: 11, color: '#475569', alignment: 'center', margin: [0, 0, 0, 12] },
      {
        table: { widths: ['*'], body: [[{ text: '', fillColor: brandGreen, margin: [0, 1, 0, 1] }]] },
        layout: 'noBorders',
        margin: [40, 0, 40, 18],
      },
      {
        columns: [
          { text: [{ text: 'تهیه‌کننده: ', bold: true, color: '#334155' }, { text: organization, color: '#334155' }], alignment: 'right', fontSize: 10 },
          { text: [{ text: 'تاریخ تهیه: ', bold: true, color: '#334155' }, { text: todayFa, color: '#334155' }], alignment: 'left', fontSize: 10 },
        ],
        margin: [0, 0, 0, 20],
      },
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
      { text: CLIENT_ORGANIZATION_FA, alignment: 'center', fontSize: 9, color: '#334155', margin: [0, 0, 0, 8] },
      // ── BODY.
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
      // Keep the detailed catalogue off the compact genre-distribution page.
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
        // Keep the archive's décor summary distinct from the programme-content summary.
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
          { text: fixZwnj(cleanCategory(show.category)), fontSize: 8, color: '#64748B', margin: [0, 0, 0, 6], keepWithNext: metadata.length > 0 || !!summary || !!decorSummary || !!description },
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
      { text: p.reportText || 'این گزارش به‌صورت خودکار از داده‌های انتخاب‌شده در آرشیو بانک رسانه تهیه شده است. اطلاعات و دسته‌بندی‌ها مطابق داده‌های ثبت‌شده در زمان تهیه گزارش هستند.', fontSize: 8, color: '#475569' },
    ],
  };
}

/** Generate the report entirely in the browser and return a PDF Blob. */
export async function generateReportPdfBlob(p: ReportPdfPayload): Promise<Blob> {
  if (!p.appLogoDataUrl.startsWith('data:image/')) {
    throw new Error('لوگوی رسمی بانک رسانه برای ساخت PDF بارگذاری نشد؛ خروجی ناقص ساخته نمی‌شود.');
  }
  if (!p.organizationLogoDataUrl.startsWith('data:image/')) {
    throw new Error('لوگوی رسمی مانیتورینگ مرکز طرح و برنامه سیما برای ساخت PDF بارگذاری نشد؛ خروجی ناقص ساخته نمی‌شود.');
  }
  const pdfModule: any = await import('@digicole/pdfmake-rtl');
  const pdfMake: any = pdfModule.default || pdfModule;
  // Embed the RTL and Latin font files. The fork's VirtualFileSystem accepts
  // raw byte arrays, so no Node Buffer is required in the browser.
  const virtualFonts: any = await import('@digicole/pdfmake-rtl/build/vfs_fonts');
  const fontFiles: Record<string, string> = virtualFonts.default || virtualFonts;
  for (const [filename, base64] of Object.entries(fontFiles)) {
    pdfMake.virtualfs.writeFileSync(filename, base64ToUint8(String(base64)));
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

  // The Persian-digit mirror fix: fontkit reverses every Arabic-script run,
  // which mirrors numbers (۱۴۰۴ → ۴۰۴۱). Pre-reversing digit runs here
  // restores the correct visual order while keeping letters/نیم‌فاصله intact.
  const docDefinition = applyRtlDigitFixToDoc(buildReportDocDefinition(p));
  const buffer: ArrayBuffer | Uint8Array = await pdfMake.createPdf(docDefinition).getBuffer();
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
}

// Deliberate integration hook: acceptance tests (and power users) can call
// window.__bankresanehGeneratePdfReport(payload) to produce the exact file
// the export modal produces.
declare global {
  interface Window {
    __bankresanehGeneratePdfReport?: (payload: ReportPdfPayload) => Promise<Blob>;
  }
}
if (typeof window !== 'undefined') {
  window.__bankresanehGeneratePdfReport = generateReportPdfBlob;
}

// Keep the NextRequest type import referenced for typing parity with the
// server route mirror (prevents accidental incompatible signature drift).
export type PdfRequestLike = Pick<NextRequest, 'headers'>;
