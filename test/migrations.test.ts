import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { migrate, loadMigrations, appliedMigrations } from '../src/migrations/runner.js';

const real = loadMigrations();

describe('migration runner', () => {
  it('openDb applies all migrations on a fresh PGlite and records them', async () => {
    const db = await openDb();
    const applied = await appliedMigrations(db);
    expect(applied.map((r) => r.id)).toEqual(real.map((m) => m.id));
    expect(real.length).toBeGreaterThanOrEqual(3);
    for (const t of ['leads', 'workspaces', 'users', 'sessions', 'auth_tokens', 'password_credentials', 'audit_log']) {
      const r = await db.query(`SELECT to_regclass('public.${t}') AS t`);
      expect(r[0].t).toBe(t);
    }
    // own auth: no dependency on a Supabase auth schema
    expect(real.find((m) => m.name === 'auth')!.sql).not.toMatch(/auth\.users|supabase/i);
    await db.close();
  });

  it('is idempotent: a second run applies nothing', async () => {
    const db = await openDb();
    const again = await migrate(db);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied.length).toBe(real.length);
    expect((await appliedMigrations(db)).length).toBe(real.length);
    await db.close();
  });

  it('legacy inserts without workspace_id still work', async () => {
    const db = await openDb();
    await db.query(`INSERT INTO leads (id, name) VALUES ('l1','A')`);
    const r = await db.query(`SELECT workspace_id FROM leads WHERE id='l1'`);
    expect(r[0].workspace_id).toBe('default');
    await db.close();
  });

  it('a failing migration rolls back entirely and is not recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '001_ok.sql'), 'CREATE TABLE ok_t (id int);');
    writeFileSync(join(dir, '002_bad.sql'), 'CREATE TABLE half_t (id int); INSERT INTO nope_missing VALUES (1);');
    const db = await openDb(undefined, { migrate: false });
    await expect(migrate(db, { dir })).rejects.toThrow(/002_bad\.sql failed/);
    expect((await appliedMigrations(db)).map((r) => r.id)).toEqual([1]);
    expect((await db.query(`SELECT to_regclass('public.ok_t') AS t`))[0].t).toBe('ok_t');
    expect((await db.query(`SELECT to_regclass('public.half_t') AS t`))[0].t).toBeNull();
    // fixing the file lets the next run pick it up
    writeFileSync(join(dir, '002_bad.sql'), 'CREATE TABLE half_t (id int);');
    const r = await migrate(db, { dir });
    expect(r.applied).toEqual(['002_bad.sql']);
    await db.close();
  });

  it('refuses an applied migration whose file changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a_t (id int);');
    const db = await openDb(undefined, { migrate: false });
    await migrate(db, { dir });
    writeFileSync(join(dir, '001_a.sql'), 'CREATE TABLE a_t (id int, x int);');
    await expect(migrate(db, { dir })).rejects.toThrow(/checksum mismatch/);
    await db.close();
  });
});
