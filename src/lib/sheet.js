// Read the first sheet of an uploaded .xlsx or .csv file into rows of trimmed strings.
import ExcelJS from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { HttpError } from './http.js';

const cellText = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (v.text) return String(v.text);
    if (v.result != null) return String(v.result);
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/, '');
  }
  return String(v);
};

export async function readSheet(file) {
  const name = file.originalname.toLowerCase();
  if (name.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer);
    const ws = wb.worksheets[0];
    if (!ws) throw new HttpError(400, 'The Excel file has no sheets');
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const vals = [];
      for (let c = 1; c <= ws.columnCount; c++) vals.push(cellText(row.getCell(c).value).trim());
      rows.push(vals);
    });
    return rows;
  }
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const text = file.buffer.toString('utf8').replace(/^﻿/, '');
    return parseCsv(text, { relax_column_count: true, skip_empty_lines: true, trim: true });
  }
  throw new HttpError(400, 'Upload a .csv or .xlsx file (Excel: File → Save As → Excel Workbook or CSV)');
}

export const normHeader = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
