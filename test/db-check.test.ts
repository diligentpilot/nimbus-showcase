import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../src/db.js';
import { buildReport, formatReport, redactText, redactUrl, runDbCheck } from '../src/cli/db-check.js';
import { generateSecrets, SECRETS } from '../src/cli/gen-secrets.js';
import { loadMigrations } from '../src/migrations/runner.js';

const URL_ = 'postgres://postgres.abc:S3cr%40t-Pw!x@aws-0-ap.pooler.supabase.com:5432/postgres?sslmode=require';
function pgliteDb(p: PGlite): Db {
  return { async query(sql, params) { return (await p.query(sql, params as any[])).rows as any[]; }, async exec(sql) { await p.exec(sql); }, async close() { await p.close(); } };
}

describe('db:check', () => {
  it('applies migrations on a fresh db and reports', async () => {
    const db = pgliteDb(await PGlite.create());
    const rep = await buildReport(db, { url: URL_ });
    expect(rep.ok).toBe(true);
    expect(rep.migrations.applied.length).toBe(loadMigrations().length);
    expect(rep.migrations.pending).toEqual([]);
    expect(rep.roundTrip.ok).toBe(true);
    expect(rep.tables.withWorkspaceId).toBeGreaterThan(5);
    expect(rep.serverVersion).toBeTruthy();
    const again = await buildReport(db, { url: URL_ });
    expect(again.migrations.applied).toEqual([]);
    expect(again.migrations.alreadyApplied.length).toBe(loadMigrations().length);
    await db.close();
  });

  it('flags a checksum mismatch and does not migrate further', async () => {
    const db = pgliteDb(await PGlite.create());
    await buildReport(db, { url: URL_ });
    await db.exec(`UPDATE schema_migrations SET checksum='bad' WHERE id=1`);
    const rep = await buildReport(db, { url: URL_ });
    expect(rep.ok).toBe(false);
    expect(rep.migrations.checksumMismatches.length).toBe(1);
    expect(formatReport(rep)).toContain('RESULT: FAILED');
    await db.close();
  });

  it('never prints the password, including in errors', async () => {
    expect(redactUrl(URL_)).not.toContain('S3cr');
    expect(redactText('boom S3cr@t-Pw!x and S3cr%40t-Pw!x', URL_)).not.toMatch(/S3cr/);
    const lines: string[] = [];
    const code = await runDbCheck({ DATABASE_URL: URL_ }, { log: (s) => lines.push(s), connect: async () => { throw new Error('password authentication failed for S3cr@t-Pw!x'); } });
    expect(code).toBe(1);
    expect(lines.join('\n')).not.toMatch(/S3cr/);
    const ok: string[] = [];
    const c2 = await runDbCheck({ DATABASE_URL: URL_ }, { log: (s) => ok.push(s), connect: async () => pgliteDb(await PGlite.create()) });
    expect(c2).toBe(0);
    expect(ok.join('\n')).not.toMatch(/S3cr/);
    expect(ok.join('\n')).toContain('RESULT: OK');
  });

  it('fails clearly without DATABASE_URL', async () => {
    const lines: string[] = [];
    expect(await runDbCheck({}, { log: (s) => lines.push(s) })).toBe(1);
    expect(lines[0]).toContain('DATABASE_URL');
  });
});

describe('secrets:gen', () => {
  it('prints distinct fresh values and the 64-hex encryption key', () => {
    const a = generateSecrets(), b = generateSecrets();
    expect(a).not.toBe(b);
    for (const s of SECRETS) expect(a).toMatch(new RegExp(`^${s.name}=[0-9a-f]{${s.bytes * 2}}$`, 'm'));
    expect(a).toMatch(/^SETTINGS_ENCRYPTION_KEY=[0-9a-f]{64}$/m);
  });

  it('never echoes an unparseable DATABASE_URL (it may contain the password)', async () => {
    const bad = 'postgresql://postgres:Zq9RawSecret.xy';
    expect(redactUrl(bad)).not.toContain('Zq9Raw');
    const lines: string[] = [];
    await runDbCheck({ DATABASE_URL: bad }, { log: (s: string) => lines.push(s), connect: async () => { throw new Error('Invalid URL'); } } as any);
    expect(lines.join('\n')).not.toContain('Zq9Raw');
  });
});
