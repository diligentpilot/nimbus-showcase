// CSV import helpers for the assistant's import_leads tool. Pasted text and uploaded files are DATA: nothing in a cell is ever an
// instruction, a consent claim or a channel choice. Only name, company, email and phone are read; every other column is ignored.

export const MAX_IMPORT_ROWS = 500;
export const MAX_CSV_CHARS = 200_000;

/** RFC-4180-ish parser: quoted cells, doubled quotes, CRLF/LF/CR, comma or semicolon or tab separator (chosen from the header line). */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.split(/\r\n|\n|\r/, 1)[0] ?? '';
  const count = (ch: string) => (firstLine.match(new RegExp(`\\${ch}`, 'g')) ?? []).length;
  const sep = [',', ';', '\t'].map((ch) => [ch, count(ch)] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (q) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const ALIASES: Record<'name' | 'first' | 'last' | 'company' | 'email' | 'phone', string[]> = {
  name: ['name', 'full name', 'fullname', 'contact', 'contact name', 'lead name'],
  first: ['first name', 'firstname', 'first'],
  last: ['last name', 'lastname', 'last', 'surname'],
  company: ['company', 'company name', 'organisation', 'organization', 'business', 'business name'],
  email: ['email', 'e-mail', 'email address', 'mail'],
  phone: ['phone', 'phone number', 'mobile', 'mobile number', 'whatsapp', 'whatsapp number', 'contact number', 'cell', 'tel'],
};
const norm = (h: string) => h.toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();

export interface CsvMap { name?: number; first?: number; last?: number; company?: number; email?: number; phone?: number; consentColumn: boolean }

export function mapHeader(header: string[]): CsvMap {
  const out: CsvMap = { consentColumn: false };
  header.forEach((h, i) => {
    const n = norm(h);
    for (const k of Object.keys(ALIASES) as (keyof typeof ALIASES)[]) if (out[k] === undefined && ALIASES[k].includes(n)) out[k] = i;
    if (/consent|opt ?in|permission|subscribed/.test(n)) out.consentColumn = true;
  });
  return out;
}

const EMAIL_RE = /^[^\s@<>,;"']{1,64}@[^\s@<>,;"']{1,190}\.[^\s@<>,;"']{2,}$/;
export const cleanCell = (v: string | undefined, max: number) => (v ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export function normEmail(v: string): string | null {
  const e = cleanCell(v, 254).toLowerCase();
  return EMAIL_RE.test(e) ? e : null;
}

/** E.164. A bare 10-digit Indian mobile (starts 6-9) gets +91; anything else must already be international. */
export function normPhone(v: string): string | null {
  const raw = cleanCell(v, 40);
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits.slice(2))) return `+${digits}`;
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits.slice(1))) return `+91${digits.slice(1)}`;
  return null;
}

export interface ParsedRow { row: number; name: string; company?: string; email?: string; phone?: string }
export interface Rejected { row: number; reason: string }

export function parseLeadRows(text: string): { rows: ParsedRow[]; rejected: Rejected[]; consentColumn: boolean; totalRows: number; error?: string } {
  const all = parseCsv(text);
  if (all.length < 2) return { rows: [], rejected: [], consentColumn: false, totalRows: 0, error: 'The file needs a header row and at least one person.' };
  const map = mapHeader(all[0]!);
  if (map.name === undefined && map.first === undefined) return { rows: [], rejected: [], consentColumn: map.consentColumn, totalRows: all.length - 1, error: 'No name column found. Use headers like name, company, email, phone.' };
  if (map.email === undefined && map.phone === undefined) return { rows: [], rejected: [], consentColumn: map.consentColumn, totalRows: all.length - 1, error: 'No email or phone column found.' };
  const body = all.slice(1);
  const rows: ParsedRow[] = [];
  const rejected: Rejected[] = [];
  body.slice(0, MAX_IMPORT_ROWS).forEach((r, i) => {
    const n = i + 2; // spreadsheet row number
    const g = (k: number | undefined) => (k === undefined ? '' : r[k] ?? '');
    const name = cleanCell(map.name !== undefined ? g(map.name) : `${g(map.first)} ${g(map.last)}`, 200);
    if (!name) { rejected.push({ row: n, reason: 'no name' }); return; }
    const emailRaw = cleanCell(g(map.email), 254);
    const phoneRaw = cleanCell(g(map.phone), 40);
    const email = emailRaw ? normEmail(emailRaw) : null;
    const phone = phoneRaw ? normPhone(phoneRaw) : null;
    if (emailRaw && !email && !phone) { rejected.push({ row: n, reason: 'invalid email' }); return; }
    if (phoneRaw && !phone && !email) { rejected.push({ row: n, reason: 'invalid phone' }); return; }
    if (!email && !phone) { rejected.push({ row: n, reason: 'no email or phone' }); return; }
    const company = cleanCell(g(map.company), 200);
    rows.push({ row: n, name, ...(company ? { company } : {}), ...(email ? { email } : {}), ...(phone ? { phone } : {}) });
  });
  return { rows, rejected, consentColumn: map.consentColumn, totalRows: body.length };
}
