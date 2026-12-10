/**
 * Operator-only credit tools. Reads DATABASE_URL / DATABASE_PATH from process.env only.
 *   npm run credits:grant     -- --workspace ID --credits N --source manual --reason "..." [--expires YYYY-MM-DD] [--ref PAYMENT_ID]
 *   npm run credits:adjust    -- --workspace ID --credits -N --reason "..." [--refund]
 *   npm run credits:payer     -- --workspace ID --provider email|whatsapp|voice|places|enrichment --payer platform|customer|internal
 *   npm run credits:report    -- [--workspace ID] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *   npm run credits:reconcile -- --from YYYY-MM-DD --to YYYY-MM-DD [--apply] [--workspace ID]
 */
import { openDbFromEnv } from '../db.js';
import { reconcile } from '../credits/reconcile.js';
import { adjust, grant, GRANT_SOURCES, payerKey, PAYERS, summary, type GrantSource, type Summary } from '../credits/service.js';
import type { Db } from '../db.js';
import { scoped } from '../tenancy/scope.js';

const PROVIDERS = ['email', 'whatsapp', 'voice', 'places', 'enrichment'];

export function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else { out[a.slice(2)] = next; i++; }
  }
  return out;
}

const day = (v: string, name: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`--${name} must be a date like 2026-12-31`);
  return v;
};
/** The first moment of a day in India. */
const startOfDay = (d: string) => new Date(`${d}T00:00:00+05:30`);

export function formatSummary(s: Summary): string {
  const n = (v: number) => (Math.round(v * 100) / 100).toLocaleString('en-IN');
  const lines = [`Workspace ${s.workspaceId}`, `  all time: granted ${n(s.granted)}, corrections ${n(s.adjusted)}, used ${n(s.used)}, balance ${n(s.balance)} credits (grant expiry not yet applied)`];
  for (const r of s.bySku) lines.push(`  ${r.sku} [${r.payer}]: ${r.events} records, quantity ${n(r.quantity)}, ${n(r.credits)} credits, estimated Rs ${n(r.costInr)}`);
  if (!s.bySku.length) lines.push('  no usage in this period');
  for (const a of s.byAgent) if (a.agentId) lines.push(`  agent ${a.agentId}: ${n(a.credits)} credits, estimated Rs ${n(a.costInr)}`);
  for (const u of s.unpriced) lines.push(`  NO RATE: ${u.sku} (${u.events} records charged nothing)`);
  return lines.join('\n');
}

export async function runCredits(db: Db, command: string, argv: string[], now: Date = new Date()): Promise<string> {
  const a = parseArgs(argv);
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : undefined);
  const need = (k: string) => { const v = str(k); if (!v) throw new Error(`--${k} is required`); return v; };
  const workspace = async () => {
    const id = need('workspace');
    if (!(await db.query(`SELECT 1 FROM workspaces WHERE id = $1`, [id])).length) throw new Error(`no workspace ${id}`);
    return id;
  };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);

  if (command === 'grant') {
    const id = await workspace();
    const source = (str('source') ?? 'manual') as GrantSource;
    if (!GRANT_SOURCES.includes(source)) throw new Error(`--source must be one of ${GRANT_SOURCES.join(', ')}`);
    const expires = str('expires');
    const g = await grant(db, id, {
      source, credits: Number(need('credits')), reason: need('reason'), at: now,
      expiresAt: expires ? new Date(startOfDay(day(expires, 'expires')).getTime() + 86_400_000) : null, externalRef: str('ref') ?? null,
    });
    if (!g) return 'Already granted for that reference: nothing changed.';
    return `Granted ${g.millicredits / 1000} credits (${g.id}). Balance: ${(await summary(db, id, { from: today, to: today })).balance} credits.`;
  }
  if (command === 'adjust') {
    const id = await workspace();
    const r = await adjust(db, id, { credits: Number(need('credits')), reason: need('reason'), kind: a.refund ? 'refund' : 'adjust', at: now });
    return `Recorded ${r.millicredits / 1000} credits (${r.id}). Balance: ${(await summary(db, id, { from: today, to: today })).balance} credits.`;
  }
  if (command === 'payer') {
    const id = await workspace();
    const provider = need('provider'); const payer = need('payer');
    if (!PROVIDERS.includes(provider)) throw new Error(`--provider must be one of ${PROVIDERS.join(', ')}`);
    if (!(PAYERS as readonly string[]).includes(payer)) throw new Error(`--payer must be one of ${PAYERS.join(', ')}`);
    await scoped(db, id).query(
      `INSERT INTO settings (workspace_id, key, value, is_secret, updated_at) VALUES ($WS, $1, $2, false, now()) ON CONFLICT (workspace_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [payerKey(provider), payer]);
    return `${id}: ${provider} is now paid by ${payer} (applies to new usage only).`;
  }
  if (command === 'report') {
    const from = day(str('from') ?? `${today.slice(0, 8)}01`, 'from');
    const to = day(str('to') ?? today, 'to');
    const spaces = str('workspace') ? [{ id: await workspace() }] : await db.query<{ id: string }>(`SELECT id FROM workspaces ORDER BY id`);
    const parts: string[] = [`Usage ${from} to ${to} (India time). Rates are estimates: compare with real provider bills.`];
    for (const { id } of spaces) parts.push(formatSummary(await summary(db, id, { from, to })));
    return parts.join('\n\n');
  }
  if (command === 'reconcile') {
    const from = startOfDay(day(need('from'), 'from'));
    const to = new Date(startOfDay(day(need('to'), 'to')).getTime() + 86_400_000);
    const r = await reconcile(db, { from, to, apply: a.apply === true, ...(str('workspace') ? { workspaceId: await workspace() } : {}) });
    const lines = r.missing.map((m) => `  ${m.workspaceId} ${m.input.sku} ${m.input.sourceType}:${m.input.sourceRef} quantity ${m.input.quantity}`);
    return [`${r.missing.length} actions without a usage record.${r.applied ? ` Recorded ${r.recorded}.` : ' Nothing written (add --apply to record them).'}`,
      'AI calls and search result checks cannot be rebuilt and are not included.', ...lines].join('\n');
  }
  throw new Error('unknown command: use grant, adjust, payer, report or reconcile');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command = '', ...rest] = process.argv.slice(2);
  (async () => {
    const db = await openDbFromEnv();
    try { console.log(await runCredits(db, command, rest)); }
    finally { await db.close(); }
  })().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
