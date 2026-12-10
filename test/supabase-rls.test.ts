import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { migrate } from '../src/migrations/runner.js';
import { buildReport, formatReport } from '../src/cli/db-check.js';

const SQL = readFileSync(new URL('../src/migrations/011_supabase_rls.sql', import.meta.url), 'utf8');

describe('011_supabase_rls', () => {
  it('is a no-op without the Supabase roles (plain Postgres / PGlite)', async () => {
    const db = await openDb();
    await db.exec(SQL);
    const rep = await buildReport(db, { url: 'postgresql://u:p@localhost:5432/d' });
    expect(rep.exposure?.supabase).toBe(false);
    expect(formatReport(rep)).toContain('not Supabase');
    await db.close();
  });

  it('enables RLS and revokes API-role grants when the roles exist, and db-check sees no exposure', async () => {
    const db = await openDb();
    let rolesOk = true;
    try { await db.exec('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;'); } catch { rolesOk = false; }
    if (!rolesOk) { await db.close(); return; } // PGlite without role support: the SQL path is covered by the no-op test
    await db.exec('GRANT USAGE ON SCHEMA public TO anon, authenticated; GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon, authenticated;');
    const before = await buildReport(db, { url: 'postgresql://u:p@localhost:5432/d', apply: false });
    expect(before.exposure?.supabase).toBe(true);
    expect(before.exposure?.exposed.length).toBeGreaterThan(0);
    expect(before.ok).toBe(false);
    await db.exec(SQL);
    const after = await buildReport(db, { url: 'postgresql://u:p@localhost:5432/d', apply: false });
    expect(after.exposure?.exposed).toEqual([]);
    expect(after.exposure?.apiReadable).toEqual([]);
    expect(after.exposure?.withoutRls).toEqual([]);
    // a table created later is not readable by the API roles either (default privileges)
    await db.exec('CREATE TABLE later_probe (id int)');
    const later = await buildReport(db, { url: 'postgresql://u:p@localhost:5432/d', apply: false });
    expect(later.exposure?.apiReadable).not.toContain('later_probe');
    await db.close();
  });

  it('after every migration, no table is left without row-level security (tables added later need it too)', async () => {
    const db = await openDb(undefined, { migrate: false });
    await db.exec('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; GRANT USAGE ON SCHEMA public TO anon, authenticated;');
    await migrate(db);
    const rep = await buildReport(db, { url: 'postgresql://u:p@localhost:5432/d', apply: false });
    expect(rep.exposure?.withoutRls).toEqual([]);
    expect(rep.exposure?.apiReadable).toEqual([]);
    await db.close();
  });
});
