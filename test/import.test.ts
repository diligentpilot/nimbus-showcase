import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { normalizePhone, parseCsv, importLeads, loadDnd } from '../src/cli/import.js';

describe('normalizePhone', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['98765 43210', '+919876543210'],
    ['098765-43210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['+91 98765 43210', '+919876543210'],
    ['0091 9876543210', '+919876543210'],
    ['+91-0-9876543210', '+919876543210'],
    ['+14155552671', '+14155552671'],
  ])('%s -> %s', (a, b) => expect(normalizePhone(a)).toBe(b));
  it.each(['', '12345', '5876543210', 'abc', '+91 12345', '98765432101234'])('rejects %s', (a) => expect(normalizePhone(a)).toBeNull());
});

describe('parseCsv', () => {
  it('handles quotes, commas, escaped quotes, newlines, CRLF and BOM', () => {
    const rows = parseCsv('﻿Name,Company,Email\r\n"Rao, Asha","Acme ""Pvt"" Ltd",a@x.in\r\n"Multi\nline",B,b@x.in\r\n\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: 'Rao, Asha', company: 'Acme "Pvt" Ltd', email: 'a@x.in' });
    expect(rows[1]!.name).toBe('Multi\nline');
  });
});

async function setup() {
  const db = await openDb();
  return { db, engine: new Engine({ db, adapters: {} }) };
}

describe('importLeads', () => {
  it('imports, dedupes, validates, defaults consent to cold, keeps extra columns', async () => {
    const { engine } = await setup();
    const rows = parseCsv([
      'name,company,email,phone,city,consent',
      'Asha,Acme,Asha@Acme.in,98765 43210,Pune,',
      'Asha Again,Acme,asha@acme.in,,,',
      'Ravi,Beta,,+91 91234 56789,Delhi,inbound',
      'Bad,Gamma,not-an-email,12345,,',
      'Phone Dup,Delta,,9123456789,,',
      'Maya,Eps,maya@eps.example.com,,Goa,weird',
      ',,,,,',
    ].join('\n'));
    const s = await importLeads(engine, rows);
    expect(s.imported).toBe(3);
    expect(s.skipped.map((k) => k.reason)).toEqual([
      'duplicate within file', 'no valid email or phone', 'duplicate within file',
    ]);
    const asha = (await engine.findLead({ email: 'asha@acme.in' }))!;
    expect(asha.consent).toBe('cold');
    expect(asha.phone).toBe('+919876543210');
    expect(asha.attrs.city).toBe('Pune');
    expect((await engine.findLead({ phone: '+919123456789' }))!.consent).toBe('inbound');
    expect((await engine.findLead({ email: 'maya@eps.example.com' }))!.consent).toBe('cold');
    expect(s.warnings.some((w) => w.includes('unknown consent'))).toBe(true);
  });

  it('skips existing leads and suppressed identifiers', async () => {
    const { engine } = await setup();
    await engine.createLead({ name: 'Old', email: 'old@x.in' });
    await engine.suppress('gone@x.in', 'email', 'test');
    await engine.suppress('+919000000001', 'phone', 'test');
    const s = await importLeads(engine, parseCsv('name,email,phone\nOld,old@x.in,\nGone,gone@x.in,\nP,,9000000001\nNew,new@x.in,'), { consent: 'existing_contact' });
    expect(s.imported).toBe(1);
    expect(s.skipped.map((k) => k.reason)).toEqual(['already exists', 'suppressed (opted out earlier)', 'suppressed (opted out earlier)']);
    expect((await engine.findLead({ email: 'new@x.in' }))!.consent).toBe('existing_contact');
  });
});

describe('loadDnd', () => {
  it('loads numbers with or without header and normalises them', async () => {
    const { db } = await setup();
    const r = await loadDnd(db, 'phone\n9876543210\n+91 91234 56789\nbogus\n9876543210');
    expect(r).toEqual({ loaded: 2, invalid: 1 });
    expect((await db.query('SELECT count(*)::int n FROM dnd_numbers'))[0].n).toBe(2);
    const r2 = await loadDnd(db, '9000000002\n9000000003');
    expect(r2.loaded).toBe(2);
  });
});
