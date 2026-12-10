import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Engine } from '../engine.js';
import type { Db } from '../db.js';
import { ws } from '../tenancy/scope.js';
import type { Lead } from '../types.js';

export type Consent = Lead['consent'];
export type CsvRow = Record<string, string>;

const CONSENTS: Consent[] = ['inbound', 'existing_contact', 'cold'];

/** Minimal RFC-4180-ish CSV parser: quoted fields, escaped quotes, embedded newlines, BOM, CRLF. */
export function parseCsvRaw(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

/** Parse CSV with a header row into objects keyed by normalised (lower-case, snake_case) header. */
export function parseCsv(text: string): CsvRow[] {
  const raw = parseCsvRaw(text);
  if (!raw.length) return [];
  const headers = raw[0]!.map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  return raw.slice(1).map((r) => {
    const o: CsvRow = {};
    headers.forEach((h, i) => { if (h) o[h] = (r[i] ?? '').trim(); });
    return o;
  });
}

/** Normalise to E.164. Indian numbers: 10-digit, 0-prefixed, 91-prefixed, +91, 0091. Returns null if invalid. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).trim();
  if (/e\+?\d+$/i.test(s) && /^\d+(\.\d+)?e/i.test(s)) return null; // spreadsheet scientific notation: data already lost
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (!plus) {
    if (d.startsWith('00')) d = d.slice(2);
    else {
      if (d.startsWith('0')) d = d.replace(/^0+/, '');
      if (d.length === 10) return /^[6-9]/.test(d) ? `+91${d}` : null;
      if (d.length === 12 && d.startsWith('91')) return /^[6-9]/.test(d[2]!) ? `+${d}` : null;
      if (d.length === 12 && d.startsWith('0')) d = d.slice(1);
      return null;
    }
  }
  // explicit international form
  if (d.startsWith('91')) {
    const rest = d.slice(2).replace(/^0+/, '');
    return rest.length === 10 && /^[6-9]/.test(rest) ? `+91${rest}` : null;
  }
  return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
}

const EMAIL_RE = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]{2,}$/;
export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const e = raw.trim().toLowerCase();
  return EMAIL_RE.test(e) ? e : null;
}

const ALIASES: Record<'name' | 'company' | 'email' | 'phone' | 'consent', string[]> = {
  name: ['name', 'full_name', 'contact_name', 'contact'],
  company: ['company', 'company_name', 'organization', 'organisation', 'business'],
  email: ['email', 'email_address', 'e-mail', 'e_mail', 'mail'],
  phone: ['phone', 'phone_number', 'mobile', 'mobile_number', 'whatsapp', 'contact_number', 'tel'],
  consent: ['consent', 'consent_source'],
};
const ALIAS_SET = new Set(Object.values(ALIASES).flat());

function pick(row: CsvRow, key: keyof typeof ALIASES): string {
  for (const a of ALIASES[key]) if (row[a]) return row[a]!;
  return '';
}

export interface SkippedRow { row: number; reason: string; name?: string; }
export interface ImportSummary {
  imported: number;
  skipped: SkippedRow[];
  warnings: string[];
  leadIds: string[];
}

/** Import parsed CSV rows via the engine. `row` numbers in the summary are spreadsheet line numbers (header = 1). */
export async function importLeads(
  engine: Engine,
  rows: CsvRow[],
  opts: { consent?: Consent } = {},
): Promise<ImportSummary> {
  const defaultConsent: Consent = opts.consent ?? 'cold';
  const out: ImportSummary = { imported: 0, skipped: [], warnings: [], leadIds: [] };
  const seenEmail = new Set<string>();
  const seenPhone = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const line = i + 2;
    const rawEmail = pick(row, 'email');
    const rawPhone = pick(row, 'phone');
    const email = normalizeEmail(rawEmail);
    const phone = normalizePhone(rawPhone);
    const label = pick(row, 'name') || pick(row, 'company') || rawEmail || rawPhone || undefined;
    const skip = (reason: string) => out.skipped.push({ row: line, reason, name: label });

    if (rawEmail && !email) out.warnings.push(`row ${line}: invalid email "${rawEmail}" ignored`);
    if (rawPhone && !phone) out.warnings.push(`row ${line}: invalid phone "${rawPhone}" ignored`);
    if (!email && !phone) { skip(rawEmail || rawPhone ? 'no valid email or phone' : 'no email or phone'); continue; }

    if ((email && seenEmail.has(email)) || (phone && seenPhone.has(phone))) { skip('duplicate within file'); continue; }
    if (email) seenEmail.add(email);
    if (phone) seenPhone.add(phone);

    const ids = [email, phone].filter(Boolean) as string[];
    const sup = await engine.sdb.query('SELECT 1 FROM suppression WHERE workspace_id=$WS AND identifier = ANY($1::text[]) LIMIT 1', [ids]);
    if (sup.length) { skip('suppressed (opted out earlier)'); continue; }

    if (await engine.findLead({ email: email ?? undefined, phone: phone ?? undefined })) { skip('already exists'); continue; }

    let consent = defaultConsent;
    const rowConsent = pick(row, 'consent').toLowerCase().replace(/[\s-]+/g, '_');
    if (rowConsent) {
      if ((CONSENTS as string[]).includes(rowConsent)) consent = rowConsent as Consent;
      else out.warnings.push(`row ${line}: unknown consent "${rowConsent}", using "${defaultConsent}"`);
    }

    const name = pick(row, 'name') || pick(row, 'company') || (email ? email.split('@')[0]! : '');
    if (!name) { skip('no name'); continue; }

    const attrs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) if (v && !ALIAS_SET.has(k)) attrs[k] = v;
    attrs.import_source = 'csv';

    const lead = await engine.createLead({
      name, company: pick(row, 'company') || undefined,
      email: email ?? undefined, phone: phone ?? undefined, consent, attrs,
    });
    if (phone) {
      const dnd = await engine.sdb.query('SELECT 1 FROM dnd_numbers WHERE workspace_id=$WS AND phone=$1', [phone]);
      if (dnd.length) out.warnings.push(`row ${line}: ${phone} is on the DND list (no calls/WhatsApp)`);
    }
    out.imported++;
    out.leadIds.push(lead.id);
  }
  return out;
}

/** Load a DND registry CSV/list (first column or a "phone" column, or one number per line) into dnd_numbers. */
export async function loadDnd(db: Db, text: string): Promise<{ loaded: number; invalid: number }> {
  const raw = parseCsvRaw(text);
  let phoneCol = 0;
  let start = 0;
  if (raw[0]) {
    const idx = raw[0].findIndex((h) => /phone|mobile|number/i.test(h));
    if (idx >= 0) { phoneCol = idx; start = 1; }
    else if (!normalizePhone(raw[0][0])) start = 1; // header-ish first row
  }
  const phones = new Set<string>();
  let invalid = 0;
  for (const r of raw.slice(start)) {
    const p = normalizePhone(r[phoneCol]);
    if (p) phones.add(p); else invalid++;
  }
  const list = [...phones];
  for (let i = 0; i < list.length; i += 500) {
    await ws(db).query(
      'INSERT INTO dnd_numbers (workspace_id, phone) SELECT $WS, unnest($1::text[]) ON CONFLICT (workspace_id, phone) DO NOTHING',
      [list.slice(i, i + 500)],
    );
  }
  return { loaded: list.length, invalid };
}

export function formatSummary(s: ImportSummary): string {
  const lines = [`Imported: ${s.imported}`, `Skipped: ${s.skipped.length}`];
  const byReason = new Map<string, number>();
  for (const k of s.skipped) byReason.set(k.reason, (byReason.get(k.reason) ?? 0) + 1);
  for (const [r, n] of byReason) lines.push(`  - ${r}: ${n}`);
  if (s.skipped.length) {
    lines.push('Skipped rows:');
    for (const k of s.skipped.slice(0, 50)) lines.push(`  line ${k.row}: ${k.reason}${k.name ? ` (${k.name})` : ''}`);
    if (s.skipped.length > 50) lines.push(`  ... and ${s.skipped.length - 50} more`);
  }
  if (s.warnings.length) {
    lines.push('Warnings:');
    for (const w of s.warnings.slice(0, 50)) lines.push(`  ${w}`);
    if (s.warnings.length > 50) lines.push(`  ... and ${s.warnings.length - 50} more`);
  }
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const files: string[] = [];
  let consent: Consent | undefined;
  let dnd: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--consent') consent = args[++i] as Consent;
    else if (a.startsWith('--consent=')) consent = a.slice(10) as Consent;
    else if (a === '--dnd') dnd = args[++i];
    else if (a.startsWith('--dnd=')) dnd = a.slice(6);
    else files.push(a);
  }
  if (consent && !CONSENTS.includes(consent)) { console.error(`--consent must be one of ${CONSENTS.join('|')}`); process.exit(2); }
  if (!files[0] && !dnd) {
    console.error('Usage: npx tsx src/cli/import.ts leads.csv [--consent inbound|existing_contact|cold] [--dnd dnd.csv]');
    process.exit(2);
  }
  // Imported lazily so the pure functions above can be imported without opening a database.
  const { openDbFromEnv } = await import('../db.js');
  const { Engine } = await import('../engine.js');
  const db = await openDbFromEnv(process.env);
  try {
    if (dnd) {
      const r = await loadDnd(db, readFileSync(dnd, 'utf8'));
      console.log(`DND: loaded ${r.loaded} numbers (${r.invalid} invalid rows ignored)`);
    }
    if (files[0]) {
      const engine = new Engine({ db, adapters: {} });
      const summary = await importLeads(engine, parseCsv(readFileSync(files[0], 'utf8')), { consent });
      console.log(formatSummary(summary));
    }
  } finally {
    await db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
