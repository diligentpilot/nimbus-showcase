import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Db } from '../db.js';

/**
 * Numbered SQL migrations (src/migrations/NNN_name.sql), applied once, in order, recorded in `schema_migrations`.
 * Works through the plain Db interface, so it behaves the same on PGlite and on real Postgres.
 *
 * Each migration runs as ONE multi-statement simple query (an implicit transaction on both backends) together with the
 * bookkeeping INSERT, so a migration is applied entirely or not at all. Rules for migration files:
 *  - no BEGIN/COMMIT, no CREATE INDEX CONCURRENTLY, no `$1` params (it is one simple query);
 *  - prefer IF NOT EXISTS / idempotent forms; never edit an applied file (its checksum is verified, a changed file stops boot);
 *  - add new tenant-owned tables with a `workspace_id text NOT NULL REFERENCES workspaces(id)` column.
 */
export interface Migration { id: number; name: string; file: string; sql: string; checksum: string }
export interface MigrateResult { applied: string[]; alreadyApplied: string[] }

export const MIGRATIONS_DIR = fileURLToPath(new URL('./', import.meta.url));

const FILE_RE = /^(\d{3,})_([a-z0-9][a-z0-9_-]*)\.sql$/;

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const out: Migration[] = [];
  for (const f of readdirSync(dir).sort()) {
    const m = FILE_RE.exec(f);
    if (!m) continue;
    const sql = readFileSync(`${dir.replace(/\/+$/, '')}/${f}`, 'utf8');
    out.push({ id: Number(m[1]), name: m[2]!, file: f, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  out.sort((a, b) => a.id - b.id);
  for (let i = 1; i < out.length; i++) if (out[i]!.id === out[i - 1]!.id) throw new Error(`duplicate migration number ${out[i]!.id}: ${out[i - 1]!.file} and ${out[i]!.file}`);
  return out;
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

const ENSURE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  id         int PRIMARY KEY,
  name       text NOT NULL,
  checksum   text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

export async function appliedMigrations(db: Db): Promise<{ id: number; name: string; checksum: string; applied_at: string }[]> {
  await db.exec(ENSURE);
  return (await db.query<{ id: number | string; name: string; checksum: string; applied_at: string }>('SELECT id, name, checksum, applied_at FROM schema_migrations ORDER BY id'))
    .map((r) => ({ ...r, id: Number(r.id) }));
}

/** Apply every pending migration. Idempotent and safe to call from several processes at once. */
export async function migrate(db: Db, opts: { dir?: string; migrations?: Migration[]; log?: (m: string) => void } = {}): Promise<MigrateResult> {
  const migrations = opts.migrations ?? loadMigrations(opts.dir);
  const log = opts.log ?? (() => undefined);
  const done = new Map((await appliedMigrations(db)).map((r) => [r.id, r]));
  for (const [id, r] of done) {
    const m = migrations.find((x) => x.id === id);
    if (m && m.checksum !== r.checksum) throw new Error(`migration ${m.file} was modified after it was applied (checksum mismatch). Add a new migration instead of editing an applied one.`);
  }
  const res: MigrateResult = { applied: [], alreadyApplied: [] };
  for (const m of migrations) {
    if (done.has(m.id)) { res.alreadyApplied.push(m.file); continue; }
    const script = `LOCK TABLE schema_migrations IN EXCLUSIVE MODE;\n${m.sql}\n;\nINSERT INTO schema_migrations (id, name, checksum) VALUES (${m.id}, ${q(m.name)}, ${q(m.checksum)});`;
    try {
      await db.exec(script);
      res.applied.push(m.file);
      log(`migration applied: ${m.file}`);
    } catch (e) {
      // Lost a race with another process that applied it first? Then it is fine.
      const now = await db.query('SELECT 1 FROM schema_migrations WHERE id=$1', [m.id]);
      if (now.length) { res.alreadyApplied.push(m.file); continue; }
      throw new Error(`migration ${m.file} failed (nothing from it was kept): ${String(e)}`);
    }
  }
  return res;
}
