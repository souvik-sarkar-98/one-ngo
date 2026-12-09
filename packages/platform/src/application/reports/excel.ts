import type { ReportModel } from './model.js';
import type { ReportColumn, ReportDef } from '../../runtime/definitions/types.js';
import { MANAGEMENT_REPORT } from './model.js';

type XlsxSheet = import('wasm-xlsxwriter').Worksheet;
type XlsxFormat = import('wasm-xlsxwriter').Format;

const FORMAT: Record<NonNullable<ReportColumn['format']>, string> = {
  text: '@',
  number: '#,##0.00',
  money: '#,##0.00',
  date: 'yyyy-mm-dd',
  percent: '0.00%',
};

function columnName(index: number): string {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

const COVER = 'Cover';

function sheetName(name: string): string {
  const clean = name.replace(/[\\/*?:[\]]/g, ' ').trim() || 'Sheet';
  return clean.slice(0, 31);
}

/** Excel sheet names are case-insensitive and must be unique, so a repeat gets a " (2)" style suffix within the 31-character limit. */
function uniqueSheetName(base: string, taken: Set<string>): string {
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = `${base.slice(0, 31 - suffix.length)}${suffix}`;
  }
  taken.add(name.toLowerCase());
  return name;
}

function cell(value: unknown, format: ReportColumn['format']): string | number | Date | null {
  if (value === undefined || value === null) return null;
  if (value === '***' || format === 'text' || format === undefined) return typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (format === 'date') {
    const s = String(value);
    const d = /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T00:00:00Z`) : new Date(s);
    return Number.isNaN(d.getTime()) ? s : d;
  }
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : String(value);
}

interface Sheet {
  name: string;
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
}

/** The sheets after the cover: one per configured dataset, or one per dataset when none are configured. */
function sheetsOf(def: ReportDef, model: ReportModel): Sheet[] {
  const specs: { dataset: string; columns?: ReportColumn[] }[] = def.outputs?.excel?.sheets ?? def.datasets.map((d) => ({ dataset: d.key }));
  const taken = new Set([COVER.toLowerCase()]);
  return specs.map((spec) => {
    const data = model.datasets[spec.dataset];
    const rows = data?.rows ?? [];
    const columns: ReportColumn[] = spec.columns?.length
      ? spec.columns
      : Object.keys(rows[0] ?? {})
          .filter((field) => field !== 'related')
          .map((field) => ({ field }));
    return { name: uniqueSheetName(sheetName(data?.label || spec.dataset), taken), columns, rows };
  });
}

const PREVIEW_ROWS = 200;

const escape = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

const shown = (value: unknown): string => (value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

/** The workbook's sheets as a page, so a person can check an Excel report before it is published. */
export function renderSheetsHtml(def: ReportDef, model: ReportModel): string {
  const params = Object.values(model.params).map(shown).filter(Boolean).join(' · ');
  const signed = (model.signatories ?? []).map((signatory) => [signatory.name, signatory.designation].filter(Boolean).join(', ')).filter(Boolean).join(' · ');
  const sheets = sheetsOf(def, model).map((sheet) => {
    const head = sheet.columns.map((c) => `<th>${escape(c.header || c.field)}</th>`).join('');
    const body = sheet.rows
      .slice(0, PREVIEW_ROWS)
      .map((row) => `<tr>${sheet.columns.map((c) => `<td>${escape(shown(row[c.field]))}</td>`).join('')}</tr>`)
      .join('');
    const more = sheet.rows.length > PREVIEW_ROWS ? `<p class="more">${sheet.rows.length - PREVIEW_ROWS} more rows in the file.</p>` : '';
    return `<section><div class="tab">${escape(sheet.name)}</div><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}</section>`;
  });
  return `<style>
body { font: 13px 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #0f172a; margin: 16px; }
h1 { font-size: 16px; margin: 0; } .sub { color: #475569; margin: 2px 0 14px; }
.tab { display: inline-block; border: 1px solid #d5dbe2; border-bottom: 0; border-radius: 6px 6px 0 0; padding: 4px 10px; font-weight: 700; }
table { border-collapse: collapse; width: 100%; margin-bottom: 16px; }
th, td { border: 1px solid #e2e8f0; padding: 4px 8px; text-align: left; white-space: nowrap; }
th { background: #f1f5f9; } .more { color: #475569; }
</style><h1>${escape(def.label)}</h1><p class="sub">${escape(params)}</p>${signed ? `<p class="sub">${escape(signed)}</p>` : ''}${sheets.join('')}`;
}

/** An xlsx workbook: a cover sheet, then one sheet per configured dataset. */
export async function renderWorkbook(def: ReportDef, model: ReportModel): Promise<Buffer> {
  // Loaded on first use: the WebAssembly writer is only needed when a report is exported to Excel.
  const { Workbook, Format, Formula, ExcelDateTime } = await import('wasm-xlsxwriter');
  const wb = new Workbook();

  const formats = new Map<string, XlsxFormat>();
  const formatFor = (numFormat: string): XlsxFormat => {
    let format = formats.get(numFormat);
    if (!format) {
      format = new Format().setNumFormat(numFormat);
      formats.set(numFormat, format);
    }
    return format;
  };

  // Rows and columns are zero-based in the writer's API.
  const writeRow = (sheet: XlsxSheet, row: number, values: unknown[]) => {
    values.forEach((v, col) => {
      if (v === null || v === undefined) return;
      if (typeof v === 'number') sheet.writeNumber(row, col, v);
      else if (typeof v === 'boolean') sheet.writeBoolean(row, col, v);
      else sheet.writeString(row, col, String(v));
    });
  };

  // cell() returns UTC instants; write them as UTC wall-clock time so the day does not shift with the server's time zone.
  const excelDate = (d: Date) =>
    ExcelDateTime.fromYMD(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()).andHMSMilli(
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
      d.getUTCMilliseconds(),
    );

  const cover = wb.addWorksheet();
  cover.setName(COVER);
  let coverRow = 0;
  writeRow(cover, coverRow++, [MANAGEMENT_REPORT]);
  writeRow(cover, coverRow++, [def.label]);
  writeRow(cover, coverRow++, ['Organisation', model.org.name]);
  for (const signatory of model.signatories ?? []) {
    writeRow(cover, coverRow++, ['Signatory', [signatory.name, signatory.designation].filter(Boolean).join(', ')]);
  }
  writeRow(cover, coverRow++, ['Generated', model.generatedAt]);
  coverRow++;
  writeRow(cover, coverRow++, ['Parameter', 'Value']);
  for (const [key, value] of Object.entries(model.params)) {
    writeRow(cover, coverRow++, [key, value === null || value === undefined ? '' : String(value)]);
  }
  for (const [key, value] of Object.entries(model.calculations)) {
    writeRow(cover, coverRow++, [key, value === null || value === undefined ? '' : String(value)]);
  }

  for (const { name, columns, rows } of sheetsOf(def, model)) {
    const sheet = wb.addWorksheet();
    sheet.setName(name);
    sheet.setFreezePanes(1, 0);
    // Filter only the header and data rows, so the Total row stays out of the filter range.
    if (columns.length) sheet.autofilter(0, 0, rows.length, columns.length - 1);
    writeRow(sheet, 0, columns.map((c) => c.header || c.field));
    rows.forEach((row, idx) => {
      const r = idx + 1;
      columns.forEach((c, col) => {
        const val = cell(row[c.field], c.format);
        if (val === null || val === undefined) return;
        const numFormat = c.format && c.format !== 'text' ? formatFor(FORMAT[c.format]) : undefined;
        if (val instanceof Date) sheet.writeDateWithFormat(r, col, excelDate(val), numFormat ?? formatFor(FORMAT.date));
        else if (typeof val === 'number') {
          if (numFormat) sheet.writeNumberWithFormat(r, col, val, numFormat);
          else sheet.writeNumber(r, col, val);
        } else if (typeof val === 'boolean') sheet.writeBoolean(r, col, val);
        else if (numFormat) sheet.writeStringWithFormat(r, col, String(val), numFormat);
        else sheet.writeString(r, col, String(val));
      });
    });
    if (columns.some((c) => c.total) && rows.length) {
      const totalRow = rows.length + 1; // zero-based: below the header and the data rows
      const last = rows.length + 1; // one-based last data row, for the SUM range
      columns.forEach((c, col) => {
        if (c.total) sheet.writeFormula(totalRow, col, new Formula(`=SUM(${columnName(col)}2:${columnName(col)}${last})`));
        else if (col === 0) sheet.writeString(totalRow, col, 'Total');
      });
    }
  }
  return Buffer.from(wb.saveToBufferSync());
}
