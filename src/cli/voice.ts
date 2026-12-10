import { fileURLToPath } from 'node:url';
import type { Db } from '../db.js';
import { DEFAULT_WORKSPACE } from '../tenancy/scope.js';
import { buildCampaignPayload, scheduleOfAgent } from '../voice/sarvam-campaign.js';
import { DEFAULT_SCHEDULE } from '../agents/model.js';
import { VoiceProfiles, maskNumber, profileReadiness, validateProfileInput, type VoiceProfile } from '../voice/profiles.js';
import { pickVariables } from '../channels/sarvam.js';
import { cohortRow, cohortVariables } from '../voice/delivery.js';
import { workspaceSarvamWebhookUrl } from '../voice/config.js';
import { sarvamBases, type SarvamConfig } from '../channels/sarvam.js';
import type { Lead, LeadContext } from '../types.js';

// Operator tool for voice profiles (unit 7.1): which Sarvam voice agent belongs to which workspace. This is how "configure from Claude" works:
// the owner says which agent for which account, the operator runs these commands. No code change, no UI for the end user.
//
//   npm run voice -- list [--workspace <id|slug>]
//   npm run voice -- set --workspace <id|slug> --name "Hindi reminder" --app-id <id> --app-version 3 --connection-id <id> --number +918012345678
//                        [--org-id <id>] [--sarvam-workspace-id <id>] [--api-key-env NAME | --api-key-stdin | --platform-key] [--default] [--purpose reminders,hindi] [--yes]
//   npm run voice -- remove --workspace <..> --name <profile> [--yes]
//   npm run voice -- default --workspace <..> --name <profile> [--yes]
//   npm run voice -- test --workspace <..> [--profile <name>]        (validates; prints the exact payload it WOULD send; no network)
//   npm run voice -- webhook-url --workspace <..> [--reveal]        (the URL to paste into Sarvam; secret hidden unless --reveal)
//
// Safe by default: every write is a dry run until --yes. A secret is read ONLY from the environment variable named by --api-key-env or from stdin, never from the
// command line, and is never printed. Customer workspaces only: the legacy default workspace needs --allow-default. Reads DATABASE_URL / DATABASE_PATH from the
// process environment only (never a dotenv file). Every write leaves an audit row (voice.profile_set / voice.profile_remove / voice.profile_default).

type Env = Record<string, string | undefined>;
export interface VoiceCliIo { db: Db; env: Env; stdin?: () => Promise<string>; out?: (s: string) => void; now?: () => Date }

const USAGE = `usage: npm run voice -- <command> [options]
  list [--workspace <id|slug>]
  set --workspace <id|slug> --name <profile> --app-id <id> --connection-id <id> --number <+E164> [--app-version N]
      [--org-id <id>] [--sarvam-workspace-id <id>] [--api-key-env NAME | --api-key-stdin | --platform-key] [--default] [--purpose tag,tag] [--variables a,b | --all-variables] [--yes]
  remove  --workspace <..> --name <profile> [--yes]
  default --workspace <..> --name <profile> [--yes]
  test    --workspace <..> [--profile <name>]     validates and prints the campaign payload it WOULD send (no network)
  webhook-url --workspace <..> [--reveal]          the URL to paste into Sarvam (secret hidden unless --reveal)
Writes are a dry run until --yes. Secrets are read only from the environment variable named by --api-key-env, or stdin. Add --allow-default for the legacy default workspace.`;

const BOOL = new Set(['yes', 'all-variables', 'allow-default', 'reveal', 'default', 'platform-key', 'api-key-stdin', 'help']);
const SECRET_FLAGS = ['api-key', 'key', 'secret', 'token', 'password', 'apikey'];

export function parseVoiceArgs(argv: string[]): { cmd: string; flags: Record<string, string | true>; errors: string[] } {
  const [cmd = '', ...rest] = argv;
  const flags: Record<string, string | true> = {};
  const errors: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) { errors.push(`unexpected argument "${a.slice(0, 40)}"`); continue; }
    const eq = a.indexOf('=');
    const k = (eq > 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
    if (SECRET_FLAGS.includes(k)) { errors.push(`--${k}: never pass a secret on the command line. Put it in an environment variable and use --api-key-env NAME, or pipe it with --api-key-stdin.`); if (eq < 0 && rest[i + 1] && !rest[i + 1]!.startsWith('--')) i++; continue; }
    if (BOOL.has(k)) { flags[k] = true; continue; }
    const v = eq > 0 ? a.slice(eq + 1) : rest[i + 1];
    if (v === undefined || (eq < 0 && v.startsWith('--'))) { errors.push(`--${k} needs a value`); continue; }
    flags[k] = v;
    if (eq < 0) i++;
  }
  return { cmd, flags, errors };
}

const FLAGS_OK = new Set(['workspace', 'name', 'profile', 'app-id', 'app-version', 'connection-id', 'number', 'org-id', 'sarvam-workspace-id', 'api-key-env', 'purpose', 'variables', ...BOOL]);

export async function runVoiceCli(argv: string[], io: VoiceCliIo): Promise<number> {
  const out = io.out ?? ((s: string) => console.log(s));
  const { cmd, flags, errors } = parseVoiceArgs(argv);
  const str = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);
  for (const k of Object.keys(flags)) if (!FLAGS_OK.has(k)) errors.push(`unknown option --${k}`);
  if (!cmd || flags.help || !['list', 'set', 'remove', 'default', 'test', 'webhook-url'].includes(cmd)) { out(USAGE); return cmd && !flags.help ? 2 : cmd ? 0 : 2; }
  if (errors.length) { for (const e of errors) out(`error: ${e}`); return 2; }

  const store = new VoiceProfiles(io.db, io.env.SETTINGS_ENCRYPTION_KEY);
  const yes = flags.yes === true;
  const now = io.now ?? (() => new Date());

  // ---- workspace (every action is scoped to one, except a plain `list`) ----
  let ws: { id: string; name: string; slug: string; webhook_key: string | null } | undefined;
  const wsRef = str('workspace');
  if (wsRef) {
    ws = (await io.db.query<{ id: string; name: string; slug: string; webhook_key: string | null }>(`SELECT id, name, slug, webhook_key FROM workspaces WHERE id=$1 OR lower(slug)=lower($1)`, [wsRef]))[0];
    if (!ws) { out(`error: no workspace "${wsRef}" (use its id or slug)`); return 1; }
    if (ws.id === DEFAULT_WORKSPACE && flags['allow-default'] !== true) { out('error: that is the legacy default workspace, which runs on the server environment. Add --allow-default if you really mean it.'); return 1; }
  } else if (cmd !== 'list') { out('error: --workspace <id|slug> is required'); return 2; }

  const audit = async (action: string, name: string, meta: Record<string, unknown>) => {
    await io.db.query(
      `INSERT INTO audit_log (ts, workspace_id, actor_type, actor_id, action, target_type, target_id, meta) VALUES ($1::timestamptz,$2,'system','voice-cli',$3,'voice_profile',$4,$5::jsonb)`,
      [now().toISOString(), ws!.id, action, name, JSON.stringify(meta)]);
  };
  const line = (p: VoiceProfile, wsName?: string) =>
    `${wsName ? `${wsName}  ` : ''}${p.name}  app ${p.appId} v${p.appVersion}  ${p.agentPhoneNumber}  key:${p.apiKeyRef === 'own' ? (p.hasOwnKey ? 'own (stored)' : 'own (MISSING)') : 'platform'}${p.isDefault ? '  DEFAULT' : ''}${p.purpose.length ? `  [${p.purpose.join(',')}]` : ''}${p.inputVariables ? `  variables: ${p.inputVariables.join(',')}` : ''}`;

  if (cmd === 'list') {
    const rows = ws
      ? (await store.list(ws.id)).map((p) => ({ ws: ws!, p }))
      : await (async () => {
        const all = await io.db.query<{ id: string; name: string; slug: string }>(`SELECT id, name, slug FROM workspaces WHERE id <> $1 OR $2::boolean ORDER BY created_at, id`, [DEFAULT_WORKSPACE, flags['allow-default'] === true]);
        const res: { ws: { id: string; name: string; slug: string }; p: VoiceProfile }[] = [];
        for (const w of all) for (const p of await store.list(w.id)) res.push({ ws: w, p });
        return res;
      })();
    if (!rows.length) { out('no voice profiles'); return 0; }
    for (const r of rows) out(line(r.p, `${r.ws.slug} (${r.ws.id})`));
    return 0;
  }
  const w = ws!;

  if (cmd === 'webhook-url') {
    if (!w.webhook_key) { out('error: this workspace has no webhook key yet'); return 1; }
    out(workspaceSarvamWebhookUrl(io.env, w.webhook_key, flags.reveal === true));
    if (!io.env.SARVAM_WEBHOOK_SECRET) out('note: SARVAM_WEBHOOK_SECRET is not set on the server, so this webhook rejects everything until it is.');
    if (!io.env.PUBLIC_URL) out('note: PUBLIC_URL is not set on the server.');
    out(flags.reveal === true ? 'This URL contains the shared secret. Paste it into Sarvam only; do not share it in chat.' : 'The secret is hidden. Add --reveal to print it (to paste into Sarvam).');
    return 0;
  }

  if (cmd === 'test') {
    const p = await store.resolve(w.id, str('profile'));
    if (!p) { out(str('profile') ? `error: no profile named "${str('profile')}" in ${w.slug}` : `error: ${w.slug} has no default voice profile`); return 1; }
    const ready = profileReadiness(p, io.env);
    out(`Profile "${p.name}" in ${w.slug}: app ${p.appId} v${p.appVersion}, connection ${p.connectionId}, number ${p.agentPhoneNumber} (key: ${p.apiKeyRef})`);
    out(ready.ready ? 'Ready: calls can go out.' : `NOT ready:\n${ready.problems.map((x) => `  - ${x}`).join('\n')}`);
    const hook = w.webhook_key && io.env.PUBLIC_URL ? workspaceSarvamWebhookUrl(io.env, w.webhook_key, false) : undefined;
    const cfg: SarvamConfig = {
      apiKey: 'REDACTED', orgId: p.orgId || io.env.SARVAM_ORG_ID || '<org id>', workspaceId: p.sarvamWorkspaceId || io.env.SARVAM_WORKSPACE_ID || '<sarvam workspace id>',
      appId: p.appId, appVersion: p.appVersion, connectionId: p.connectionId, agentPhoneNumber: p.agentPhoneNumber, webhookUrl: hook, ...(sarvamBases(io.env) ? { baseUrls: sarvamBases(io.env)! } : {}),
    };
    const t = now();
    const end = new Date(t.getTime() + 8 * 3_600_000);
    const payload = buildCampaignPayload({ name: 'Sample agent 2026-01-01', description: 'GTM agent ag_sample', start: t.toISOString(), end: end.toISOString(), rate: 0.1, schedule: scheduleOfAgent(DEFAULT_SCHEDULE), retries: 0, metadata: { workspace_id: w.id, agent_id: 'ag_sample' } }, io.env, cfg);
    const sample: Lead = { id: 'lead_sample', name: 'Asha Sharma', company: 'Sample Co', email: null, phone: '+919800000000', status: 'ACTIVE', attrs: {}, consent: 'existing_contact', createdAt: t.toISOString() };
    const ctx: LeadContext = { lead: sample, timeline: [], now: t.toISOString(), stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['voice'], playbook: '' };
    const row = cohortRow(sample, 'va_0123456789abcdef', pickVariables(cohortVariables(ctx, { objective: 'Remind about the appointment tomorrow', stepText: 'Remind about the appointment tomorrow', agentName: 'Sample agent', attemptRef: 'va_0123456789abcdef' }, io.env), p.inputVariables));
    out('\nNothing is sent. When an agent with a call step runs, the platform would send (UNVERIFIED against the real Sarvam, see docs/team/VOICE.md):');
    out(`\n1. POST <scheduling>/v1/orgs/${cfg.orgId}/workspaces/${cfg.workspaceId}/campaigns  (once per agent, profile and day)\n${JSON.stringify(payload, null, 2)}`);
    out(`\n2. POST <scheduling>/v1/orgs/${cfg.orgId}/workspaces/${cfg.workspaceId}/campaigns/<campaign_id>/cohorts/stream  (for each cohort of newly due people)\n${JSON.stringify({ name: 'Sample-cohort', users: [row] }, null, 2)}`);
    return ready.ready ? 0 : 1;
  }

  // ---- writes: set | remove | default ----
  if (cmd === 'remove' || cmd === 'default') {
    const name = str('name');
    if (!name) { out('error: --name <profile> is required'); return 2; }
    const p = await store.get(w.id, name);
    if (!p) { out(`error: no profile named "${name}" in ${w.slug}`); return 1; }
    if (!yes) { out(`DRY RUN: would ${cmd === 'remove' ? 'remove' : 'make default'} profile "${p.name}" in ${w.slug}. Re-run with --yes.`); return 0; }
    if (cmd === 'remove') { await store.remove(w.id, p.name); await audit('voice.profile_remove', p.name, { wasDefault: p.isDefault }); out(`Removed profile "${p.name}" from ${w.slug}.`); }
    else { await store.setDefault(w.id, p.name); await audit('voice.profile_default', p.name, {}); out(`"${p.name}" is now the default profile of ${w.slug}.`); }
    return 0;
  }

  // set
  const envName = str('api-key-env');
  const sources = [envName ? 1 : 0, flags['api-key-stdin'] === true ? 1 : 0, flags['platform-key'] === true ? 1 : 0].reduce((a, b) => a + b, 0);
  if (sources > 1) { out('error: choose one key source: --api-key-env, --api-key-stdin or --platform-key'); return 2; }
  let apiKey: string | undefined;
  if (envName) {
    apiKey = io.env[envName]?.trim();
    if (!apiKey) { out(`error: the environment variable ${envName} is not set or is empty`); return 2; }
  } else if (flags['api-key-stdin'] === true) {
    apiKey = (await (io.stdin ?? readStdin)()).trim();
    if (!apiKey) { out('error: nothing was piped on stdin'); return 2; }
  }
  const earlier = str('name') ? await store.get(w.id, str('name')!) : null;
  // no key source given on an existing profile: it keeps the key source it has
  const keyRef: 'own' | 'platform' = apiKey ? 'own' : flags['platform-key'] === true ? 'platform' : earlier?.apiKeyRef ?? 'platform';
  const check = validateProfileInput({
    name: str('name') ?? '', appId: str('app-id') ?? '', appVersion: str('app-version') ? Number(str('app-version')) : undefined, connectionId: str('connection-id') ?? '', agentPhoneNumber: str('number') ?? '',
    orgId: str('org-id') ?? null, sarvamWorkspaceId: str('sarvam-workspace-id') ?? null, apiKeyRef: keyRef, ...(apiKey ? { apiKey } : {}),
    purpose: str('purpose')?.split(',').map((s) => s.trim()).filter(Boolean) ?? [], isDefault: flags.default === true,
    // --variables a,b: send only these (the app defines just these); --all-variables: send all of ours; neither: keep what the profile already has
    inputVariables: flags['all-variables'] === true ? null : str('variables') ? str('variables')!.split(',').map((s) => s.trim()).filter(Boolean) : earlier?.inputVariables ?? null,
  });
  if (!check.ok) { for (const e of check.errors) out(`error: ${e}`); return 2; }
  const v = check.value;
  const existing = earlier;
  if (apiKey && !store.secretsEditable) { out('error: SETTINGS_ENCRYPTION_KEY (64 hex characters) must be set to store an own key. Use --platform-key to use the platform key instead.'); return 1; }
  const keyWord = apiKey ? `own key (read from ${envName ? `$${envName}` : 'stdin'}, stored encrypted, never shown)` : keyRef === 'own' ? 'own key (the stored one is kept)' : 'platform key (SARVAM_API_KEY on the server)';
  out(`${existing ? 'UPDATE' : 'CREATE'} profile "${existing?.name ?? v.name}" in ${w.slug} (${w.id}): app ${v.appId} v${v.appVersion}, connection ${v.connectionId}, number ${v.agentPhoneNumber}, key: ${keyWord}${v.orgId ? `, org ${v.orgId}` : ''}${v.sarvamWorkspaceId ? `, sarvam workspace ${v.sarvamWorkspaceId}` : ''}${v.purpose.length ? `, purpose ${v.purpose.join(',')}` : ''}${v.isDefault ? ', default' : ''}`);
  if (!yes) { out('DRY RUN: nothing was written. Re-run with --yes to save.'); return 0; }
  const r = await store.upsert(w.id, { ...v, ...(apiKey ? { apiKey } : {}) }, now());
  if (!r.ok) { for (const e of r.errors) out(`error: ${e}`); return 2; }
  await audit('voice.profile_set', r.profile.name, { created: r.created, apiKeyRef: r.profile.apiKeyRef, keyChanged: !!apiKey, isDefault: r.profile.isDefault, appId: r.profile.appId, appVersion: r.profile.appVersion });
  out(`Saved profile "${r.profile.name}" in ${w.slug}${r.profile.isDefault ? ' (default)' : ''}.`);
  const ready = profileReadiness(r.profile, io.env);
  if (!ready.ready) out(`Not ready yet:\n${ready.problems.map((x) => `  - ${x}`).join('\n')}`);
  out('Next: run `voice -- webhook-url --workspace ' + w.slug + ' --reveal` and paste the URL into Sarvam.');
  return 0;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { openDbFromEnv } = await import('../db.js');
  const db = await openDbFromEnv();
  try { process.exitCode = await runVoiceCli(process.argv.slice(2), { db, env: process.env }); } finally { await db.close(); }
}
