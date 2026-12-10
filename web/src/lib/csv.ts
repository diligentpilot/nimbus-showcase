/** Small CSV helpers for the Import people dialog (preview only: the server does the real parsing and validation). */
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 5000;

/** RFC-4180-ish: quoted fields, doubled quotes, embedded newlines, BOM, CRLF. Blank lines are dropped. */
export function parseCsvText(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c;
    } else if (c === '"' && field === '') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(field); field = ''; rows.push(row); row = []; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

export type PersonColumn = 'name' | 'phone' | 'email' | 'company';
// Same header names the server accepts (src/cli/import.ts).
const ALIASES: Record<PersonColumn, string[]> = {
  name: ['name', 'full_name', 'contact_name', 'contact'],
  phone: ['phone', 'phone_number', 'mobile', 'mobile_number', 'whatsapp', 'contact_number', 'tel'],
  email: ['email', 'email_address', 'e-mail', 'e_mail', 'mail'],
  company: ['company', 'company_name', 'organization', 'organisation', 'business'],
};
export const COLUMN_LABEL: Record<PersonColumn, string> = { name: 'Name', phone: 'Phone', email: 'Email', company: 'Company' };
const norm = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

export interface CsvPreview {
  /** Column index for each detected field (first alias that matches). */
  detected: Partial<Record<PersonColumn, number>>;
  headers: string[];
  /** First rows (default 5), as typed in the file. */
  rows: string[][];
  total: number;
}

export function previewCsv(text: string, limit = 5): CsvPreview {
  const raw = parseCsvText(text);
  const headers = (raw[0] ?? []).map((h) => h.trim());
  const keys = headers.map(norm);
  const detected: CsvPreview['detected'] = {};
  for (const col of Object.keys(ALIASES) as PersonColumn[]) {
    const i = keys.findIndex((k) => ALIASES[col].includes(k));
    if (i >= 0) detected[col] = i;
  }
  return { detected, headers, rows: raw.slice(1, 1 + limit), total: Math.max(0, raw.length - 1) };
}

/** The file has nothing the server can use: no phone and no email column. */
export const lacksContactColumn = (p: CsvPreview) => p.detected.phone === undefined && p.detected.email === undefined;

/** Rows of a parsed file as objects keyed by detected field (mock import only). */
export function toPeople(text: string): { name: string; phone: string; email: string; company: string; row: number }[] {
  const raw = parseCsvText(text);
  const p = previewCsv(text, 0);
  const cell = (r: string[], c: PersonColumn) => (p.detected[c] === undefined ? '' : (r[p.detected[c]!] ?? '').trim());
  return raw.slice(1).map((r, i) => ({ name: cell(r, 'name'), phone: cell(r, 'phone'), email: cell(r, 'email'), company: cell(r, 'company'), row: i + 2 }));
}
