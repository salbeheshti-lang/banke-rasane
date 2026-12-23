import type { DocumentDefinition } from 'pdfmake/interfaces';
import { applyRtlDigitFixToDoc } from './pdf-rtl-digits';

export type ExportColumn = { header: string; key: string; width?: number };
export type ExportRow = Record<string, unknown>;

function printable(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return value.map(printable).join('، ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function exportRowsToExcel(
  fileName: string,
  sheetName: string,
  columns: ExportColumn[],
  rows: ExportRow[],
) {
  const module: any = await import('exceljs');
  const ExcelJS: any = module.default || module;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'بانک رسانه';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(sheetName, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  sheet.columns = columns.map((column) => ({
    header: column.header,
    key: column.key,
    width: column.width || 22,
  }));
  sheet.getRow(1).height = 30;
  sheet.getRow(1).eachCell((cell: any) => {
    cell.font = { name: 'Arial', bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF075B4D' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  rows.forEach((row) => {
    const values: Record<string, string> = {};
    columns.forEach((column) => { values[column.key] = printable(row[column.key]); });
    const added = sheet.addRow(values);
    added.height = 28;
    added.eachCell((cell: any) => {
      cell.font = { name: 'Arial', size: 10, color: { argb: 'FF173B35' } };
      cell.alignment = { vertical: 'top', horizontal: 'right', wrapText: true };
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFD5E7E2' } } };
    });
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rows.length + 1), column: columns.length } };
  const buffer = await workbook.xlsx.writeBuffer();
  saveBlob(new Blob([buffer as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), fileName);
}

export async function exportRowsToPdf(
  fileName: string,
  title: string,
  subtitle: string,
  columns: ExportColumn[],
  rows: ExportRow[],
) {
  const module: any = await import('@digicole/pdfmake-rtl');
  const pdfMake: any = module.default || module;
  const virtualFonts: any = await import('@digicole/pdfmake-rtl/build/vfs_fonts');
  const fontFiles: Record<string, string> = virtualFonts.default || virtualFonts;
  for (const [filename, base64] of Object.entries(fontFiles)) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    pdfMake.virtualfs.writeFileSync(filename, bytes);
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

  const body = [
    columns.map((column) => ({ text: column.header, style: 'tableHeader' })),
    ...rows.map((row) => columns.map((column) => ({
      text: printable(row[column.key]),
      fontSize: 7,
      alignment: 'right',
      margin: [2, 3, 2, 3],
    }))),
  ];
  const definition: DocumentDefinition = {
    pageSize: 'A4',
    pageOrientation: columns.length > 4 ? 'landscape' : 'portrait',
    pageMargins: [28, 42, 28, 38],
    rtl: true,
    info: { title, subject: subtitle, author: 'بانک رسانه', creator: 'بانک رسانه' },
    defaultStyle: { font: 'Cairo', fontSize: 9, alignment: 'right' },
    styles: {
      title: { fontSize: 18, bold: true, color: '#075B4D', alignment: 'right', margin: [0, 0, 0, 6] },
      subtitle: { fontSize: 9, color: '#52635F', alignment: 'right', margin: [0, 0, 0, 14] },
      tableHeader: { fontSize: 8, bold: true, color: '#FFFFFF', fillColor: '#075B4D', alignment: 'right', margin: [3, 5, 3, 5] },
    },
    content: [
      { text: title, style: 'title' },
      { text: subtitle + '  |  تاریخ تهیه: ' + new Date().toLocaleDateString('fa-IR'), style: 'subtitle' },
      {
        table: { headerRows: 1, widths: columns.map((column) => column.width ? '*' : '*'), body },
        layout: {
          fillColor: (rowIndex: number) => rowIndex % 2 === 0 ? '#F1F7F5' : null,
          hLineColor: () => '#D7E5E1',
          vLineColor: () => '#E4EEEB',
          paddingLeft: () => 4,
          paddingRight: () => 4,
          paddingTop: () => 2,
          paddingBottom: () => 2,
        },
      },
    ],
  };
  const buffer: ArrayBuffer | Uint8Array = await pdfMake.createPdf(applyRtlDigitFixToDoc(definition)).getBuffer();
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  saveBlob(new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' }), fileName);
}
