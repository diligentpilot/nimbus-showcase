import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrate } from './migrations/runner.js';

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

// PGlite = Postgres in-process. Same SQL runs on a real Postgres later;
// swap this function for a `pg` Pool wrapper with the same Db interface.
// Pass JSON as JSON.stringify(x) with a ::jsonb cast, timestamps as ISO strings with ::timestamptz.
export async function openDb(path?: string, opts: { migrate?: boolean } = {}): Promise<Db> {
  if (path) mkdirSync(dirname(path), { recursive: true });
  const pg = path ? new PGlite(path) : new PGlite();
  const db: Db = {
    async query(sql, params) {
      const r = await pg.query(sql, params as any[]);
      return r.rows as any[];
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    async close() {
      await pg.close();
    },
  };
  await applyMigrations(db, opts);
  return db;
}

async function applyMigrations(db: Db, opts: { migrate?: boolean }): Promise<void> {
  if (opts.migrate === false) return;
  try { await migrate(db); } catch (e) { await db.close().catch(() => undefined); throw e; }
}

// Real Postgres over the network (DATABASE_URL, e.g. postgres://user:pass@localhost:5432/gtm).
// Needed on small servers: the in-process PGlite alone uses over 1 GB of memory.
export async function openPgDb(url: string, opts: { migrate?: boolean } = {}): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const db: Db = {
    async query(sql, params) {
      const r = await pool.query(sql, params as any[]);
      return r.rows as any[];
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
  await applyMigrations(db, opts);
  return db;
}

// DATABASE_URL wins (real Postgres); otherwise PGlite at DATABASE_PATH (default ./data/db).
export async function openDbFromEnv(env: Record<string, string | undefined> = process.env): Promise<Db> {
  if (env.DATABASE_URL) return openPgDb(env.DATABASE_URL);
  return openDb(env.DATABASE_PATH || './data/db');
}
