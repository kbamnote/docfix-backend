import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import writeExcelFile from 'write-excel-file/node';
import type { BusinessReport } from './business-reports.js';

export const REPORT_FORMATS = ['csv', 'pdf', 'xlsx'] as const;
type Format = typeof REPORT_FORMATS[number];
const contentTypes: Record<Format, string> = {
  csv: 'text/csv; charset=utf-8',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const fileName = (report: BusinessReport, format: Format) => `docfix-${report.period}-${report.from}-${report.to}.${format}`;

function tabularReport(report: BusinessReport) {
  return [
    ['Period', 'From (UTC)', 'Through (UTC)', 'Partial period', 'Metric', 'Value', 'Unit', 'Source'],
    ...report.rows.map((row) => [report.period, report.from, report.to, report.partial ? 'Yes' : 'No',
      row.metric, row.value, row.unit, row.source]),
  ];
}

function csvReport(report: BusinessReport) {
  return Buffer.from(tabularReport(report).map((row) => row.map((value) => {
    if (value === null || typeof value === 'number') return value ?? '';
    const safe = /^[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n') + '\r\n');
}

async function pdfReport(report: BusinessReport) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('DocFix AI Business Report');
  const page = pdf.addPage([595.28, 841.89]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const dark = rgb(0.12, 0.17, 0.25);
  const muted = rgb(0.35, 0.39, 0.46);
  page.drawText('DocFix AI Business Report', { x: 48, y: 779, size: 23, font: bold, color: dark });
  page.drawText(`${report.period} | ${report.from} through ${report.to} UTC${report.partial ? ' | partial period' : ''}`,
    { x: 48, y: 747, size: 11, font: regular, color: muted });
  for (const [index, row] of report.rows.entries()) {
    const y = 704 - index * 58;
    page.drawLine({ start: { x: 48, y: y + 16 }, end: { x: 547, y: y + 16 }, thickness: 0.6, color: rgb(0.82, 0.85, 0.9) });
    page.drawText(row.metric, { x: 48, y, size: 12, font: bold, color: dark });
    const value = row.value === null ? 'Unavailable' : `${row.value.toLocaleString('en-IN')}${row.unit === 'count' ? '' : ' paise'}`;
    page.drawText(value, { x: 547 - bold.widthOfTextAtSize(value, 12), y, size: 12, font: bold, color: dark });
    page.drawText(row.source, { x: 48, y: y - 18, size: 9, font: regular, color: muted });
  }
  return Buffer.from(await pdf.save());
}

export async function exportBusinessReport(report: BusinessReport, format: Format) {
  const bytes = format === 'csv' ? csvReport(report)
    : format === 'pdf' ? await pdfReport(report)
    : await writeExcelFile(tabularReport(report), {
      sheet: 'Business report',
      columns: [14, 16, 16, 16, 34, 18, 15, 69].map((width) => ({ width })),
    }).toBuffer();
  return { bytes, contentType: contentTypes[format], fileName: fileName(report, format) };
}
