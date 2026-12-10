import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Db } from '../db.js';
import { appliedMigrations, loadMigrations, migrate, type Migration } from '../migrations/runner.js';

// Checks a real Postgres (e.g. Supabase) before first deploy: connects, applies pending migrations, prints a report.
// Run: node --env-file=.env.production node_modules/.bin/tsx src/cli/db-check.ts   (or: npm run db:check with DATABASE_URL exported)
// Reads DATABASE_URL from the process environment ONLY (never opens a dotenv file itself). Never prints the password.
// Exits 1 on any failure (cannot connect, checksum mismatch, migration failure, read-only server, round trip failed).

export interface DbCheckReport {
  ok: boolean;
  target: string; // redacted URL
  serverVersion: string | null;
  ssl: { requestedByUrl: string | null; inUse: boolean | null };
  migrations: { applied: string[]; alreadyApplied: string[]; pending: string[]; checksumMismatches: string[] };
  tables: { total: number; withWorkspaceId: number; withoutWorkspaceId: string[]; missingExpected: string[] };
  roundTrip: { ok: boolean; detail: string };
  /** Supabase only (the `anon` and `authenticated` roles exist): which tables the public Data API could reach. */
  exposure?: { supabase: boolean; withoutRls: string[]; apiReadable: string[]; exposed: string[] };
  problems: string[];
}

/** Tables every healthy install must have (from the migrations); a cheap sanity check that the right database was used. */
export const EXPECTED_TABLES = ['schema_migrations', 'workspaces', 'users', 'leads', 'events'];

/** Replace the password (raw, URL-decoded and URL-encoded forms) with *** in any text. */
export function redactText(text: string, url: string | undefined): string {
  let out = text;
  if (!url) return out;
  const forms = new Set<string>();
  try {
    const u = new URL(url);
    if (u.password) { forms.add(u.password); try { forms.add(decodeURIComponent(u.password)); } catch { /* ignore */ } }
  } catch { /* not a parseable URL: fall through to regex */ }
  for (const f of forms) if (f.length > 0) out = out.split(f).join('***');
  return out;
}

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    // Unparseable (for example a pasted password with unescaped characters, or a missing host): never echo any
    // part of it, because the text may contain the password.
    return '<DATABASE_URL could not be parsed; not shown. Check that it is a full postgresql://user:password@host:port/db URL and that special characters in the password are percent-encoded>';
  }
}

function sslModeFromUrl(url: string): string | null {
  try { return new URL(url).searchParams.get('sslmode') ?? (new URL(url).searchParams.get('ssl') ? 'ssl' : null); } catch { return null; }
}

/** Core logic, driven by any single-connection Db (so BEGIN/ROLLBACK work). Pure of process/env. */
export async function buildReport(db: Db, o: { url: string; migrations?: Migration[]; apply?: boolean }): Promise<DbCheckReport> {
  const rep: DbCheckReport = {
    ok: false, target: redactUrl(o.url), serverVersion: null,
    ssl: { requestedByUrl: sslModeFromUrl(o.url), inUse: null },
    migrations: { applied: [], alreadyApplied: [], pending: [], checksumMismatches: [] },
    tables: { total: 0, withWorkspaceId: 0, withoutWorkspaceId: [], missingExpected: [] },
    roundTrip: { ok: false, detail: 'not run' }, problems: [],
  };
  const fail = (s: string) => rep.problems.push(redactText(s, o.url));
  const files = o.migrations ?? loadMigrations();

  try { rep.serverVersion = (await db.query<{ v: string }>("SELECT current_setting('server_version') AS v"))[0]?.v ?? null; } catch (e) { fail(`could not read server version: ${String(e)}`); }
  try {
    const r = await db.query<{ ssl: boolean }>('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    rep.ssl.inUse = r.length ? !!r[0]!.ssl : null;
  } catch { rep.ssl.inUse = null; }

  // Migrations: check checksums first, never apply on top of a mismatch.
  try {
    const done = await appliedMigrations(db);
    const byId = new Map(files.map((m) => [m.id, m]));
    for (const r of done) { const m = byId.get(r.id); if (m && m.checksum !== r.checksum) rep.migrations.checksumMismatches.push(m.file); }
    if (rep.migrations.checksumMismatches.length) fail(`checksum mismatch (file edited after it was applied): ${rep.migrations.checksumMismatches.join(', ')}`);
    else if (o.apply !== false) {
      const res = await migrate(db, { migrations: files });
      rep.migrations.applied = res.applied; rep.migrations.alreadyApplied = res.alreadyApplied;
    }
    const after = new Set((await appliedMigrations(db)).map((r) => r.id));
    rep.migrations.pending = files.filter((m) => !after.has(m.id)).map((m) => m.file);
    if (rep.migrations.pending.length && o.apply !== false && !rep.migrations.checksumMismatches.length) fail(`pending migrations remain: ${rep.migrations.pending.join(', ')}`);
  } catch (e) { fail(`migrations failed: ${String(e)}`); }

  // Tables and workspace_id coverage.
  try {
    const cols = await db.query<{ table_name: string; has_ws: boolean }>(
      `SELECT t.table_name, EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.column_name = 'workspace_id') AS has_ws
         FROM information_schema.tables t WHERE t.table_schema = current_schema() AND t.table_type = 'BASE TABLE' ORDER BY t.table_name`);
    rep.tables.total = cols.length;
    rep.tables.withWorkspaceId = cols.filter((c) => c.has_ws).length;
    rep.tables.withoutWorkspaceId = cols.filter((c) => !c.has_ws).map((c) => c.table_name);
    const have = new Set(cols.map((c) => c.table_name));
    rep.tables.missingExpected = EXPECTED_TABLES.filter((t) => !have.has(t));
    if (rep.tables.missingExpected.length) fail(`expected tables missing: ${rep.tables.missingExpected.join(', ')}`);
  } catch (e) { fail(`table inspection failed: ${String(e)}`); }

  // Supabase Data API exposure: a table is exposed when the API roles can read it AND row-level security is off.
  try {
    const roles = await db.query<{ n: string | number }>("SELECT count(*) AS n FROM pg_roles WHERE rolname IN ('anon', 'authenticated')");
    if (Number(roles[0]?.n ?? 0) === 2) {
      const rows = await db.query<{ t: string; rls: boolean; readable: boolean }>(
        "SELECT c.relname AS t, c.relrowsecurity AS rls, (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT')) AS readable FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname");
      const withoutRls = rows.filter((r) => !r.rls).map((r) => r.t);
      const apiReadable = rows.filter((r) => r.readable).map((r) => r.t);
      const exposed = rows.filter((r) => r.readable && !r.rls).map((r) => r.t);
      rep.exposure = { supabase: true, withoutRls, apiReadable, exposed };
      if (exposed.length) fail(`Supabase Data API can read tables without row-level security: ${exposed.join(', ')}`);
    } else rep.exposure = { supabase: false, withoutRls: [], apiReadable: [], exposed: [] };
  } catch (e) { fail(`exposure inspection failed: ${String(e)}`); }

  // Read-write round trip inside a transaction that is always rolled back (temp table: touches no real data).
  try {
    await db.exec('BEGIN');
    try {
      const ro = (await db.query<{ transaction_read_only: string }>("SELECT current_setting('transaction_read_only') AS transaction_read_only"))[0]?.transaction_read_only;
      if (ro === 'on') throw new Error('connection is read-only (is this a replica or a read-only role?)');
      await db.exec('CREATE TEMP TABLE _db_check_probe (v text) ON COMMIT DROP');
      await db.query('INSERT INTO _db_check_probe (v) VALUES ($1)', ['ping']);
      const got = await db.query<{ v: string }>('SELECT v FROM _db_check_probe');
      if (got[0]?.v !== 'ping') throw new Error('wrote a row but did not read it back');
      rep.roundTrip = { ok: true, detail: 'wrote and read a row in a transaction, then rolled back' };
    } finally { await db.exec('ROLLBACK').catch(() => undefined); }
  } catch (e) { rep.roundTrip = { ok: false, detail: redactText(String(e), o.url) }; fail(`read-write round trip failed: ${String(e)}`); }

  rep.ok = rep.problems.length === 0;
  return rep;
}

export function formatReport(r: DbCheckReport): string {
  const L: string[] = [];
  const m = r.migrations;
  L.push(`Database:      ${r.target}`);
  L.push(`Server:        PostgreSQL ${r.serverVersion ?? 'unknown'}`);
  L.push(`SSL:           ${r.ssl.inUse === null ? 'unknown' : r.ssl.inUse ? 'in use' : 'NOT in use'} (URL sslmode=${r.ssl.requestedByUrl ?? 'not set'})`);
  L.push(`Migrations:    ${m.applied.length} applied now, ${m.alreadyApplied.length} already applied, ${m.pending.length} pending, ${m.checksumMismatches.length} checksum mismatches`);
  for (const f of m.applied) L.push(`  applied now: ${f}`);
  for (const f of m.pending) L.push(`  pending: ${f}`);
  for (const f of m.checksumMismatches) L.push(`  MISMATCH: ${f}`);
  L.push(`Tables:        ${r.tables.total} total, ${r.tables.withWorkspaceId} carry workspace_id`);
  L.push(`  without workspace_id (global tables, expected for users/workspaces/sessions etc.): ${r.tables.withoutWorkspaceId.join(', ') || 'none'}`);
  if (r.tables.missingExpected.length) L.push(`  MISSING: ${r.tables.missingExpected.join(', ')}`);
  L.push(`Round trip:    ${r.roundTrip.ok ? 'ok' : 'FAILED'} (${r.roundTrip.detail})`);
  if (r.exposure?.supabase) L.push(`Data API:      ${r.exposure.exposed.length ? 'EXPOSED: ' + r.exposure.exposed.join(', ') : 'no table readable without row-level security'} (${r.exposure.withoutRls.length} tables without RLS, ${r.exposure.apiReadable.length} readable by the API roles)`);
  else if (r.exposure) L.push('Data API:      not Supabase (no anon/authenticated roles), nothing to check');
  if (r.ssl.inUse === false) L.push('WARN: connection is not encrypted. Supabase needs ?sslmode=require on the URL.');
  for (const p of r.problems) L.push(`FAIL: ${p}`);
  L.push(r.ok ? 'RESULT: OK' : 'RESULT: FAILED');
  return L.join('\n');
}

/** Single-connection Db over a pg Client (a Pool would hand each query a different connection and break BEGIN/ROLLBACK). */
export function clientDb(client: pg.Client): Db {
  return {
    async query(sql, params) { return (await client.query(sql, params as any[])).rows as any[]; },
    async exec(sql) { await client.query(sql); },
    async close() { await client.end(); },
  };
}

export async function runDbCheck(env: Record<string, string | undefined>, opts: { log?: (s: string) => void; connect?: (url: string) => Promise<Db> } = {}): Promise<number> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const url = env.DATABASE_URL;
  if (!url) { log('FAIL: DATABASE_URL is not set in the environment. Run: node --env-file=.env.production node_modules/.bin/tsx src/cli/db-check.ts'); return 1; }
  const connect = opts.connect ?? (async (u: string) => { const c = new pg.Client({ connectionString: u, connectionTimeoutMillis: 15_000 }); await c.connect(); return clientDb(c); });
  let db: Db;
  try { db = await connect(url); } catch (e) {
    log(`Database:      ${redactUrl(url)}`);
    log(`FAIL: could not connect: ${redactText(String((e as Error)?.message ?? e), url)}`);
    log('Hints: use the Supabase pooled (session mode) connection string, add ?sslmode=require, and check IPv4 (the direct db.<ref>.supabase.co host is IPv6 only).');
    return 1;
  }
  try {
    const rep = await buildReport(db, { url });
    log(formatReport(rep));
    return rep.ok ? 0 : 1;
  } catch (e) {
    log(`FAIL: ${redactText(String((e as Error)?.message ?? e), url)}`);
    return 1;
  } finally { await db.close().catch(() => undefined); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runDbCheck(process.env).then((c) => process.exit(c));
}
