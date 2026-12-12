/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');

async function main() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('آرشیو برنامه‌ها', {
    views: [{ state: 'frozen', ySplit: 1, rightToLeft: true }],
  });
  sheet.columns = [
    { header: 'شماره', key: 'num', width: 12 },
    { header: 'نام برنامه', key: 'name', width: 28 },
    { header: 'دسته‌بندی', key: 'category', width: 20 },
  ];
  sheet.addRow({ num: 1, name: 'برنامه آزمایشی', category: 'گفتگو' });
  for (let column = 4; column <= 27; column++) sheet.getColumn(column).width = 12;
  const appLogoPath = path.join(__dirname, '..', 'public', 'banke-rasane-logo.png');
  const appLogo = fs.readFileSync(appLogoPath);
  const clientLogoPath = path.join(__dirname, '..', 'public', 'client-logo.png');
  const clientLogo = fs.readFileSync(clientLogoPath);
  for (const [label, bytes] of [['BankResaneh', appLogo], ['organization', clientLogo]]) {
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', label + ' logo is a valid PNG asset');
  }
  const appLogoId = workbook.addImage({ base64: 'data:image/png;base64,' + appLogo.toString('base64'), extension: 'png' });
  const orgLogoId = workbook.addImage({ base64: 'data:image/png;base64,' + clientLogo.toString('base64'), extension: 'png' });
  sheet.addImage(appLogoId, { tl: { col: 0, row: 0 }, ext: { width: 112, height: 80 } });
  sheet.addImage(orgLogoId, { tl: { col: 23, row: 0 }, ext: { width: 112, height: 80 } });
  const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
  assert.equal(xlsx.subarray(0, 2).toString('hex'), '504b', 'XLSX is a ZIP-based OOXML package');
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(xlsx);
  assert.equal(reopened.getWorksheet('آرشیو برنامه‌ها').getCell('B2').value, 'برنامه آزمایشی');
  assert.equal(reopened.getWorksheet('آرشیو برنامه‌ها').views[0].rightToLeft, true);
  const reopenedSheet = reopened.getWorksheet('آرشیو برنامه‌ها');
  const embeddedLogos = reopenedSheet.getImages();
  assert.equal(embeddedLogos.length, 2, 'XLSX contains both embedded official logos');
  assert.deepEqual(embeddedLogos.map(image => image.range.tl.col).sort((a, b) => a - b), [0, 23],
    'XLSX logo anchors remain on the left and right of the masthead after reopening');
  for (const image of embeddedLogos) {
    assert.equal(image.range.ext.width, 112, 'XLSX logo width survives serialization');
    assert.equal(image.range.ext.height, 80, 'XLSX logo height survives serialization');
  }
  console.log('PASS real XLSX generation, Persian values, RTL metadata, and both embedded logo anchors');

  assert.equal(clientLogo.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Organization logo is a valid PNG asset');
  const whiteClientLogo = fs.readFileSync(path.join(__dirname, '..', 'public', 'client-logo-white.png'));
  assert.equal(whiteClientLogo.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'White organization logo is a valid PNG asset');
  const clientLogoDataUrl = `data:image/png;base64,${clientLogo.toString('base64')}`;
  const htmlPdfRoute = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'export-pdf', 'route.ts'), 'utf8');
  assert.match(htmlPdfRoute, /\.print-footer\s*\{\s*display:\s*none;\s*\}/, 'HTML report footer is hidden on screen');
  assert.match(htmlPdfRoute, /@media print[\s\S]*?\.print-footer\s*\{\s*display:\s*flex/, 'HTML report footer is visible only when printing');
  assert.match(htmlPdfRoute, /CLIENT_BRANDING\.organizationFa/, 'HTML report uses the official organization identity');
  assert.doesNotMatch(htmlPdfRoute, /commissionedLabelFa|تهیه[‌ ]شده برای|Made for/, 'HTML report omits commissioning labels');
  const reportCategoryModule = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'report-category.ts'), 'utf8');
  assert.match(htmlPdfRoute, /cleanReportCategory/, 'HTML/PDF uses the shared category cleaner');
  assert.match(reportCategoryModule, /0-9۰-۹٠-٩/, 'Shared cleaner strips Persian, Arabic-Indic, and Latin numeric prefixes');
  const serverPdfRoute = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'export-pdf-file', 'route.ts'), 'utf8');
  assert.match(serverPdfRoute, /cleanReportCategory/, 'Server PDF detail pages use the shared category cleaner');
  console.log('PASS co-branding PNG asset and print-only HTML footer guards');

  const pdfModule = require('@digicole/pdfmake-rtl');
  const pdfMake = pdfModule.default || pdfModule;
  const virtualFonts = require('@digicole/pdfmake-rtl/build/vfs_fonts');
  for (const [filename, base64] of Object.entries(virtualFonts)) {
    pdfMake.virtualfs.writeFileSync(filename, Buffer.from(base64, 'base64'));
  }
  pdfMake.addFonts({
    Cairo: { normal: 'Cairo-Regular.ttf', bold: 'Cairo-Bold.ttf', italics: 'Cairo-Light.ttf', bolditalics: 'Cairo-SemiBold.ttf' },
    Roboto: { normal: 'Roboto-Regular.ttf', bold: 'Roboto-Medium.ttf', italics: 'Roboto-Italic.ttf', bolditalics: 'Roboto-MediumItalic.ttf' },
  });
  const pdf = await pdfMake.createPdf({
    rtl: true,
    pageSize: 'A4',
    footer: () => ({
      columns: [
        { text: 'مانیتورینگ مرکز طرح و برنامه سیما', fontSize: 8, alignment: 'right' },
        { image: clientLogoDataUrl, width: 16, alignment: 'left' },
      ],
    }),
    content: [
      { image: clientLogoDataUrl, width: 28, alignment: 'center' },
      { text: 'بانک رسانه', fontSize: 20, bold: true },
      { text: 'مانیتورینگ مرکز طرح و برنامه سیما', fontSize: 10, alignment: 'center' },
      { text: 'آزمون تولید فایل PDF فارسی', fontSize: 12 },
      { table: { widths: ['*', '*'], body: [['نام برنامه', 'دسته‌بندی'], ['برنامه آزمایشی', 'گفتگو']] } },
    ],
  }).getBuffer();
  const pdfBuffer = Buffer.from(pdf);
  assert.equal(pdfBuffer.subarray(0, 4).toString(), '%PDF', 'PDF output has a valid binary signature');
  assert.ok(pdfBuffer.length > 1000, 'PDF output contains a non-empty document');
  console.log('PASS binary PDF generation with Persian RTL text');

  // The actual server and Cloudflare/browser PDF generators must keep the
  // same two official logos on the cover and in every running page header.
  const pdfFileRoute = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'export-pdf-file', 'route.ts'), 'utf8');
  const pdfClient = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'pdf-client.ts'), 'utf8');
  for (const [label, source] of [['server PDF', pdfFileRoute], ['browser/Cloudflare PDF', pdfClient]]) {
    assert.match(source, /header: \(\) =>|header: \(page: number\) =>/, label + ' must define a running header');
    const headerStart = source.indexOf('header: () =>') >= 0
      ? source.indexOf('header: () =>')
      : source.indexOf('header: (page: number) =>');
    assert(headerStart >= 0, label + ' must define a running header');
    const footerStart = source.indexOf('footer:', headerStart);
    const headerBlock = source.slice(headerStart, footerStart > headerStart ? footerStart : headerStart + 1800);
    assert.doesNotMatch(headerBlock, /if \(page === 1\) return null/, label + ' must not omit the header on the cover');
    assert.match(source, /appLogoDataUrl/, label + ' must include the BankResaneh logo');
    assert.match(source, /organizationLogoDataUrl/, label + ' must include the organization logo');
    assert.match(source, /pageBreak: 'after'/, label + ' must retain the dedicated cover page');
    assert.doesNotMatch(source, /showImageMap|firstProgramArtwork|programImages|show\.images/, label + ' must not insert programme photos into the report');
  }
  assert.match(pdfFileRoute, /getAppLogoDataUrl\(request\)/, 'server PDF must load the official app logo asset');
  assert.match(pdfFileRoute, /getClientLogoDataUrl\(request\)/, 'server PDF must load the bundled organization logo fallback');
  assert.match(pdfFileRoute, /logoBytes\.byteLength >= 100/, 'empty custom logo responses must not mask the official organization logo');
  assert.match(pdfFileRoute, /organizationLogoDataUrl = logoDataUrl \|\| clientLogoDataUrl/, 'server PDF must fall back to the official organization logo');
  console.log('PASS server and browser PDF branding: both official logos on cover and every page header; no programme photos');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
