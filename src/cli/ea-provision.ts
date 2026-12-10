import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EA_DEFAULT_BASE_URL, eaConfig } from '../channels/emailingagents.js';
import { runEaCheck } from './ea-check.js';
import { ADMIN_KEY_PERMISSIONS, ENGINE_KEY_PERMISSIONS, WEBHOOK_EVENTS, ProvisionError, brandSlug, last4, provisionResources, publicUrlProblem } from '../settings/ea-connect.js';
export { ADMIN_KEY_PERMISSIONS, ENGINE_KEY_PERMISSIONS, WEBHOOK_EVENTS, brandSlug };

// Provisions an emailingagents account for this engine through the API: pod, inbox, a minimal pod-scoped key and a webhook,
// then writes the results into the deployable env file. DRY-RUN by default; --yes applies.
//
//   npx tsx src/cli/ea-provision.ts --brand "Acme" [--username outreach] [--env .env.production] [--yes]
//   npx tsx src/cli/ea-provision.ts --status [--brand "Acme"]            (read-only report)
//   flags: --rotate-key (create a new scoped key when one exists whose secret is lost)
//          --recreate-webhook (delete and re-create our webhook to obtain a fresh signing secret)
//
// The ADMIN key (EA_ADMIN_KEY env var or `.env.admin` in the project root) is NEVER written to the target env file,
// because deploy/deploy.sh ships that file to the server. The script refuses to run if it finds EA_ADMIN_KEY in it.
// Secrets are never printed (only "ends with ...") and are redacted from every error.
// What is verified against https://mail.yble.in/docs and what is assumed: see docs/EMAILINGAGENTS.md.

type Env = Record<string, string | undefined>;

const TIMEOUT_MS = 20_000;
const FREE_PLAN_WARNING = 'Free plan limits (organization-wide): 3 inboxes, 1 webhook, 300 sends/month, 100 sends/day (and 100/day per inbox on every plan).';


export interface ProvisionOpts {
  root?: string; // project root (default: two levels above this file)
  env?: Env; // process environment (default process.env)
  fetch?: typeof fetch;
  log?: (s: string) => void;
  errLog?: (s: string) => void;
  now?: () => Date;
  randomHex?: (bytes: number) => string;
}

interface Args {
  brand?: string; username: string; usernameExplicit: boolean; envFile: string;
  yes: boolean; status: boolean; rotateKey: boolean; recreateWebhook: boolean; help: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { username: 'outreach', usernameExplicit: false, envFile: '.env.production', yes: false, status: false, rotateKey: false, recreateWebhook: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    let k = argv[i]!;
    let v: string | undefined;
    const eq = k.indexOf('=');
    if (k.startsWith('--') && eq > 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
    const val = () => {
      if (v !== undefined) return v;
      const n = argv[++i];
      if (n === undefined || n.startsWith('--')) throw new ProvisionError(`${k} needs a value`, 2);
      return n;
    };
    switch (k) {
      case '--brand': a.brand = val().trim(); break;
      case '--username': a.username = val().trim().toLowerCase(); a.usernameExplicit = true; break;
      case '--env': a.envFile = val().trim(); break;
      case '--yes': a.yes = true; break;
      case '--status': a.status = true; break;
      case '--rotate-key': a.rotateKey = true; break;
      case '--recreate-webhook': a.recreateWebhook = true; break;
      case '--help': case '-h': a.help = true; break;
      default: throw new ProvisionError(`unknown option ${k} (see --help)`, 2);
    }
  }
  return a;
}

const HELP = `ea-provision: set up your emailingagents account for this engine through the API.

  npx tsx src/cli/ea-provision.ts --brand "Brand Name" [--username outreach] [--env .env.production] [--yes]
  npx tsx src/cli/ea-provision.ts --status [--brand "Brand Name"]

Dry-run by default (read-only calls, prints the plan). --yes applies it.
  --rotate-key         create a new scoped key although one exists whose secret was lost (the old key stays until you revoke it)
  --recreate-webhook   delete and re-create our webhook to get a fresh signing secret (only needed if the secret is not in the env file)
  --status             read-only report of what exists

Admin key: EA_ADMIN_KEY in the environment or in .env.admin (project root). Never put it in the deployable env file.`;

// ---------- env file helpers ----------

const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = LINE_RE.exec(line);
    if (!m) continue;
    let v = m[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

// Replace the line of each key in `updates` (the first occurrence; later duplicates are dropped), keep every other line and
// comment, and append keys that were missing. Commented-out lines are left alone.
export function applyEnvUpdates(text: string, updates: Record<string, string>, stamp: string): string {
  const done = new Set<string>();
  const lines = text === '' ? [] : text.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*#/.test(line) ? null : LINE_RE.exec(line);
    const k = m?.[1];
    if (k && k in updates) {
      if (done.has(k)) continue;
      done.add(k);
      out.push(`${k}=${updates[k]}`);
    } else out.push(line);
  }
  const missing = Object.keys(updates).filter((k) => !done.has(k));
  let body = out.join('\n');
  if (missing.length) {
    if (body && !body.endsWith('\n')) body += '\n';
    if (body) body += '\n';
    body += `# ---- emailingagents (written by ea-provision ${stamp}) ----\n${missing.map((k) => `${k}=${updates[k]}`).join('\n')}\n`;
  }
  return body;
}

function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
  chmodSync(file, 0o600);
}


type Res = { status: number; data: any; retryAfter: string | null };

export async function runProvision(argv: string[], opts: ProvisionOpts = {}): Promise<number> {
  const secrets = new Set<string>();
  const redact = (s: string): string => {
    let r = s;
    for (const sec of secrets) if (sec.length >= 6) r = r.split(sec).join('[redacted]');
    return r.replace(/\bam_[A-Za-z0-9]{6,}/g, 'am_[redacted]').replace(/\bwhsec_[A-Za-z0-9+/=_-]{6,}/g, 'whsec_[redacted]');
  };
  const rawOut = opts.log ?? ((s: string) => console.log(s));
  const rawErr = opts.errLog ?? ((s: string) => console.error(s));
  const out = (s = '') => rawOut(redact(s));
  const errOut = (s: string) => rawErr(redact(s));
  try {
    return await main();
  } catch (e) {
    if (e instanceof ProvisionError) { errOut(`ERROR ${e.message}`); return e.exit; }
    errOut(`ERROR unexpected: ${(e as Error).message}`);
    return 1;
  }

  async function main(): Promise<number> {
    const args = parseArgs(argv);
    if (args.help) { out(HELP); return 0; }
    const root = opts.root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const penv = opts.env ?? process.env;
    const doFetch = opts.fetch ?? fetch;
    const now = (opts.now ?? (() => new Date()))();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const randomHex = opts.randomHex ?? ((n: number) => randomBytes(n).toString('hex'));
    const apply = args.yes && !args.status;

    if (!args.status && !args.brand) throw new ProvisionError('--brand "Brand Name" is required (see --help)', 2);
    const brand = args.brand ?? '';
    const slug = brand ? brandSlug(brand) : '';
    if (brand && !slug) throw new ProvisionError('the brand name must contain letters or digits', 2);
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(args.username)) throw new ProvisionError('--username may contain only letters, digits, dot, dash and underscore', 2);

    // ----- target env file, and the admin-key-in-deployable-file refusal -----
    const envPath = path.resolve(root, args.envFile);
    const envText0 = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    const envMap0 = parseEnvText(envText0);
    if (envMap0.EA_ADMIN_KEY) {
      throw new ProvisionError(
        `refusing to run: EA_ADMIN_KEY is set inside ${args.envFile}. deploy/deploy.sh ships that file to the server, so the admin key would leave your machine.\n` +
        `Fix: delete the EA_ADMIN_KEY line from ${args.envFile}, put it in ${path.join(root, '.env.admin')} instead as a line EA_ADMIN_KEY=am_... (chmod 600 .env.admin; it is git-ignored and never deployed), and run this again. ` +
        'If that key was ever deployed, revoke it in the dashboard and create a new one.', 2);
    }

    // ----- admin key (never printed, never written to the env file) -----
    const adminFile = path.join(root, '.env.admin');
    let adminKey = (penv.EA_ADMIN_KEY ?? '').trim();
    let adminFrom = adminKey ? 'the EA_ADMIN_KEY environment variable' : '';
    if (!adminKey && existsSync(adminFile)) {
      adminKey = (parseEnvText(readFileSync(adminFile, 'utf8')).EA_ADMIN_KEY ?? '').trim();
      if (adminKey) {
        adminFrom = '.env.admin';
        if (statSync(adminFile).mode & 0o077) out('WARN  .env.admin is readable by other users. Run: chmod 600 .env.admin');
      }
    }
    if (adminKey) {
      secrets.add(adminKey);
      if (!adminKey.startsWith('am_')) throw new ProvisionError('the admin key does not look like an emailingagents key (they start with am_). Check EA_ADMIN_KEY / .env.admin.', 2);
    }

    // ----- base URL -----
    const baseRaw = (penv.EA_BASE_URL ?? envMap0.EA_BASE_URL ?? '').trim() || EA_DEFAULT_BASE_URL;
    const baseCfg = eaConfig({ EA_BASE_URL: baseRaw });
    if (baseCfg.problems.some((p) => p.includes('EA_BASE_URL'))) throw new ProvisionError(`EA_BASE_URL "${baseRaw}" is not allowed: use https (http only for localhost).`, 2);
    const baseUrl = baseCfg.baseUrl;

    // ----- http -----
    async function api(method: string, p: string, body?: unknown, key: string | undefined = adminKey): Promise<Res> {
      if (!key) throw new ProvisionError('no API key available for this call', 2);
      secrets.add(key);
      let res: Response;
      try {
        res = await doFetch(`${baseUrl}${p}`, {
          method,
          headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        throw new ProvisionError(`network error on ${method} ${p}: ${(e as Error).name === 'TimeoutError' ? 'timed out after 20s' : (e as Error).message}. Nothing is retried automatically; re-running is safe because existing resources are looked up first.`);
      }
      let data: any = null;
      try { data = JSON.parse(await res.text()); } catch { /* empty or not json */ }
      return { status: res.status, data, retryAfter: res.headers?.get?.('retry-after') ?? null };
    }
    const norm = (u: unknown) => String(u ?? '').replace(/\/+$/, '');
    const code = (r: Res): string => String(r.data?.code ?? '');
    const brief = (r: Res): string => `${r.status} ${code(r) || 'error'}${r.data?.message ? `: ${String(r.data.message).slice(0, 240)}` : ''}${r.data?.fix ? ` (${String(r.data.fix).slice(0, 200)})` : ''}`;

    const keyHelp = `The admin key needs these permissions: ${ADMIN_KEY_PERMISSIONS.join(', ')} (create it with organization scope and no permission list = full access, which also lets the plan check run).`;
    // Turns a failed response into an actionable error.
    function explain(r: Res, what: string): ProvisionError {
      const c = code(r);
      if (r.status === 401) return new ProvisionError(`the admin key was rejected (401 unauthorized) while ${what}: it is wrong, revoked or deleted. Create a new organization-scope key in the dashboard and put it in .env.admin.`);
      if (r.status === 403 && c === 'email_unverified') {
        return new ProvisionError(`403 email_unverified while ${what}: the account email is not verified, so creating API keys and sending are locked.\n` +
          'Fix: open the verification email from emailingagents and click the link (links expire after 24 hours; the dashboard can resend it, which is POST /auth/resend-verification on a dashboard session). Then run this command again; it is safe to repeat and reuses what already exists.');
      }
      if (r.status === 403 && c === 'missing_permission') return new ProvisionError(`403 missing_permission while ${what}: ${String(r.data?.message ?? '').slice(0, 200)}. ${keyHelp}`);
      if (r.status === 402 && c === 'plan_limit_exceeded') {
        const e = r.data?.errors?.[0] ?? {};
        return new ProvisionError(`402 plan_limit_exceeded while ${what}: ${e.limit ?? 'a limit'} ${e.current ?? '?'}/${e.max ?? '?'} on the ${e.plan ?? 'current'} plan. ${r.data?.fix ?? 'Delete something you no longer need in the dashboard, or upgrade the plan.'} Nothing was deleted by this script.`);
      }
      return new ProvisionError(`${what} failed: ${brief(r)}`);
    }

    async function listAll(p: string, field: string, key?: string): Promise<any[]> {
      const items: any[] = [];
      let token: string | undefined;
      for (let i = 0; i < 30; i++) {
        const q = `limit=100${token ? `&page_token=${encodeURIComponent(token)}` : ''}`;
        const r = await api('GET', `${p}${p.includes('?') ? '&' : '?'}${q}`, undefined, key);
        if (r.status !== 200) throw explain(r, `listing ${p}`);
        if (Array.isArray(r.data?.[field])) items.push(...r.data[field]);
        token = typeof r.data?.next_page_token === 'string' ? r.data.next_page_token : undefined;
        if (!token) break;
      }
      return items;
    }

    // ----- status mode -----
    if (args.status) return await statusReport();

    // ----- plan -----
    const publicProblem = publicUrlProblem(envMap0.PUBLIC_URL ?? penv.PUBLIC_URL);
    if (publicProblem) throw new ProvisionError(publicProblem, 2);
    const publicUrl = (envMap0.PUBLIC_URL ?? penv.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
    const hookUrl = `${publicUrl}/webhooks/emailingagents`;
    const podClientId = `gtm-${slug}`;
    const inboxClientId = `${podClientId}-${args.username}`;
    const keyName = `gtm-${slug}-engine`;
    const todo: string[] = []; // things a human still has to do
    const okList: string[] = [];
    let blocked = false;

    out(apply ? 'APPLYING (--yes): creating missing resources.' : 'DRY RUN: only read-only calls are made and nothing is changed. Add --yes to apply.');
    out(`Brand "${brand}" -> pod client_id ${podClientId}, inbox username ${args.username}, key "${keyName}" (pod-scoped), webhook ${hookUrl}`);
    out(`Target env file: ${args.envFile}   API: ${baseUrl}   admin key: ${adminKey ? `found in ${adminFrom} (${last4(adminKey)})` : 'NOT FOUND'}`);

    if (!adminKey) {
      if (apply) throw new ProvisionError('no admin key. Create one in the dashboard (organization scope) and save it as EA_ADMIN_KEY=am_... in .env.admin in the project root (or export EA_ADMIN_KEY).', 2);
      out('\nPlan (generic, no admin key to look at your account):');
      out(`  1. check the key and plan (GET /v0/billing/usage), ${FREE_PLAN_WARNING}`);
      out(`  2. create or reuse pod "${brand}" (client_id ${podClientId})`);
      out(`  3. create or reuse inbox "${args.username}" in that pod`);
      out(`  4. create a pod-scoped key "${keyName}" with ONLY: ${ENGINE_KEY_PERMISSIONS.join(', ')}`);
      out(`  5. create or reuse a webhook to ${hookUrl} for ${WEBHOOK_EVENTS.join(', ')}`);
      out(`  6. write EMAIL_PROVIDER, EA_BASE_URL, EA_API_KEY, EA_INBOX_ID, EA_INBOX_EMAIL, EA_WEBHOOK_SECRET, EMAIL_DAILY_CAP=90 and UNSUBSCRIBE_SECRET (if missing) into ${args.envFile} (backup first, mode 600)`);
      out('\nNo admin key found: save EA_ADMIN_KEY=am_... in .env.admin, then re-run this dry-run to see what exists in your account.');
      return 0;
    }

    // env persistence: written after every acquired secret so nothing shown only once is lost
        let backupPath: string | null = null;
    const existedAtStart = existsSync(envPath);
    let envText = envText0;
    const persist = (st: { inbox: any; secrets: Record<string, string> }) => {
      const inbox = st.inbox; const secretsFromRun = st.secrets;
      const cur = parseEnvText(envText);
      const updates: Record<string, string> = { EA_BASE_URL: baseUrl, EMAIL_DAILY_CAP: '90' };
      if (inbox?.inbox_id) { updates.EA_INBOX_ID = inbox.inbox_id; if (inbox.email) updates.EA_INBOX_EMAIL = inbox.email; }
      if (secretsFromRun.EA_API_KEY) updates.EA_API_KEY = secretsFromRun.EA_API_KEY;
      if (secretsFromRun.EA_WEBHOOK_SECRET) updates.EA_WEBHOOK_SECRET = secretsFromRun.EA_WEBHOOK_SECRET;
      if (!cur.PUBLIC_URL) updates.PUBLIC_URL = publicUrl; // it came from the process environment; the server needs it too
      if (!cur.UNSUBSCRIBE_SECRET) updates.UNSUBSCRIBE_SECRET = randomHex(32);
      const finalKey = updates.EA_API_KEY ?? cur.EA_API_KEY;
      if (finalKey && updates.EA_INBOX_ID) updates.EMAIL_PROVIDER = 'emailingagents'; // only flip the provider when the engine can really use it
      const next = applyEnvUpdates(envText, updates, now.toISOString());
      if (next === envText) return;
      if (existedAtStart && !backupPath) {
        let n = 0;
        do { backupPath = `${envPath}.bak-${stamp}${n ? `-${n}` : ''}`; n++; } while (existsSync(backupPath));
        writeFileSync(backupPath, envText, { mode: 0o600 });
        chmodSync(backupPath, 0o600);
      }
      atomicWrite(envPath, next);
      envText = next;
    };
    const r = await provisionResources({
      adminKey, brand, username: args.username, usernameExplicit: args.usernameExplicit, apply, rotateKey: args.rotateKey, recreateWebhook: args.recreateWebhook,
      baseUrl, publicUrl, fetch: doFetch, stamp, existing: envMap0, where: args.envFile, adminKeyHint: 'put it in .env.admin.',
      secrets, out, persist: (st) => { persist(st); },
    });
    const { pod, inbox, haveKey, haveHookSecret, secretsFromRun } = r;
    blocked = r.blocked;
    todo.push(...r.todo);


    // (f) env file
    out('\nEnv file');
    if (!apply) {
      out(`  would write into ${args.envFile} (backup ${path.basename(envPath)}.bak-<time>, mode 600): EMAIL_PROVIDER=emailingagents, EA_BASE_URL, EA_API_KEY, EA_INBOX_ID, EA_INBOX_EMAIL, EA_WEBHOOK_SECRET, EMAIL_DAILY_CAP=90${envMap0.UNSUBSCRIBE_SECRET ? '' : ', UNSUBSCRIBE_SECRET (generated)'}; other lines stay untouched`);
      out('\nDry run finished: nothing was changed. Re-run with --yes to apply.');
      return 0;
    }
    persist({ inbox, secrets: secretsFromRun });
    out(`  ${args.envFile} updated (mode 600)${backupPath ? `, previous version saved as ${path.basename(backupPath)}` : ''}`);

    // (g) the ea-check checks against the new scoped key
    out('\nChecks (same as ea-check, with the new scoped key)');
    const finalMap = parseEnvText(envText);
    for (const v of Object.values(finalMap)) if (v.startsWith('am_') || v.startsWith('whsec_')) secrets.add(v);
    const checkEnv: Env = { ...finalMap };
    const checkLines: string[] = [];
    const code2 = await runEaCheck(checkEnv, [], { fetch: doFetch, log: (s) => { checkLines.push(s); out(`  ${s.split('\n').join('\n  ')}`); } });
    const checkProblems = checkLines.filter((l) => l.startsWith('FAIL'));

    out('\nChecklist');
    const line = (good: boolean, s: string) => out(`  [${good ? 'OK' : 'TODO'}] ${s}`);
    line(true, 'admin key accepted (kept out of the env file)');
    line(!!pod, `pod ${pod?.pod_id ?? ''}`);
    line(!!inbox, `inbox ${inbox?.inbox_id ?? ''} <${inbox?.email ?? ''}>`);
    line(haveKey && !!finalMap.EA_API_KEY, haveKey ? `scoped key stored in ${args.envFile} (${last4(finalMap.EA_API_KEY ?? '')})` : 'scoped key: see the BLOCKED note above');
    line(haveHookSecret && !!finalMap.EA_WEBHOOK_SECRET, haveHookSecret ? 'webhook registered, signing secret stored' : 'webhook signing secret: see the BLOCKED note above');
    line(code2 === 0, code2 === 0 ? 'ea-check passed with the scoped key' : `ea-check found problems: ${checkProblems.join('; ') || 'see above'}`);
    out('  Still needs a human:');
    out('    - deploy: bash deploy/deploy.sh <domain>   (ships the env file; .env.admin is never shipped)');
    out('    - once deployed: npx tsx --env-file=.env.production src/cli/ea-check.ts --send-to you@gmail.com --yes, then Gmail "Show original": SPF, DKIM, DMARC, List-Unsubscribe');
    out('    - delete .env.admin when done (or keep it safe), and revoke any extra keys left by --rotate-key');
    for (const t of todo) out(`    - ${t}`);
    return blocked || code2 !== 0 || todo.length ? 1 : 0;

    // ----- status -----
    async function statusReport(): Promise<number> {
      const cur = envMap0;
      out('emailingagents status (read-only)');
      out(`  API: ${baseUrl}   env file: ${args.envFile}${existsSync(envPath) ? '' : ' (does not exist yet)'}`);
      out(`  EMAIL_PROVIDER in env file: ${cur.EMAIL_PROVIDER ?? '(not set)'}`);
      out(`  API key in env file: ${cur.EA_API_KEY ? `yes (${last4(cur.EA_API_KEY)})` : 'no'}`);
      out(`  webhook secret in env file: ${cur.EA_WEBHOOK_SECRET ? `yes (${last4(cur.EA_WEBHOOK_SECRET)})` : 'no'}`);
      out(`  inbox in env file: ${cur.EA_INBOX_ID ? `${cur.EA_INBOX_ID}${cur.EA_INBOX_EMAIL ? ` <${cur.EA_INBOX_EMAIL}>` : ''}` : 'no'}`);
      for (const v of [cur.EA_API_KEY, cur.EA_WEBHOOK_SECRET]) if (v) secrets.add(v);
      const hookWant = cur.PUBLIC_URL || penv.PUBLIC_URL ? `${String(cur.PUBLIC_URL ?? penv.PUBLIC_URL).replace(/\/+$/, '')}/webhooks/emailingagents` : '';
      if (!adminKey) {
        out(`  admin key: not found (no EA_ADMIN_KEY / .env.admin), so only the scoped key can be used`);
        if (!cur.EA_API_KEY) { out('  nothing more can be checked without a key'); return 0; }
        if (cur.EA_INBOX_ID) {
          const r = await api('GET', `/v0/inboxes/${encodeURIComponent(cur.EA_INBOX_ID)}`, undefined, cur.EA_API_KEY);
          out(`  inbox via scoped key: ${r.status === 200 ? `${r.data?.email ?? '?'} (status ${r.data?.status ?? '?'})` : brief(r)}`);
        }
        const w = await api('GET', '/v0/webhooks', undefined, cur.EA_API_KEY);
        if (w.status === 200) out(`  webhook registered: ${hookWant ? ((w.data?.webhooks ?? []).some((h: any) => norm(h?.url) === hookWant) ? 'yes' : 'no') : 'unknown (PUBLIC_URL not set)'}`);
        else out(`  webhooks via scoped key: ${brief(w)}`);
        return 0;
      }
      const probe = await api('GET', '/v0/pods?limit=1');
      if (probe.status !== 200) throw explain(probe, 'checking the admin key');
      const bill = await api('GET', '/v0/billing/usage');
      if (bill.status === 200) out(`  plan: ${bill.data?.plan ?? '?'}; limits ${JSON.stringify(bill.data?.limits ?? {})}; usage ${JSON.stringify(bill.data?.usage ?? {})}`);
      else out('  plan usage: not visible to this admin key (billing needs an organization key without a permission list)');
      const pods = await listAll('/v0/pods', 'pods');
      let pod = slug ? pods.find((p) => p?.client_id === `gtm-${slug}`) ?? pods.find((p) => !p?.client_id && String(p?.name ?? '').toLowerCase() === brand.toLowerCase()) : undefined;
      if (!pod && !slug && cur.EA_INBOX_ID) {
        const r = await api('GET', `/v0/inboxes/${encodeURIComponent(cur.EA_INBOX_ID)}`);
        if (r.status === 200) pod = pods.find((p) => p?.pod_id === r.data?.pod_id);
      }
      if (!pod) { out(`  pod: not found${slug ? ` (client_id gtm-${slug})` : ' (pass --brand to look it up)'}`); return 0; }
      out(`  pod: ${pod.pod_id} "${pod.name}"`);
      const inboxes = await listAll(`/v0/pods/${pod.pod_id}/inboxes`, 'inboxes');
      if (!inboxes.length) out('  inbox: none');
      for (const i of inboxes) out(`  inbox: ${i.inbox_id} <${i.email}> status ${i.status ?? '?'}${i.inbox_id === cur.EA_INBOX_ID ? ' (the one in the env file)' : ''}`);
      const keys = (await listAll('/v0/api-keys', 'api_keys')).filter((k) => k?.pod_id === pod.pod_id);
      out(`  scoped keys in this pod (dashboard): ${keys.length ? keys.map((k) => `${k.name} (${k.prefix}...)`).join(', ') : 'none'}`);
      const hooks = await listAll('/v0/webhooks', 'webhooks');
      const mine = hookWant ? hooks.filter((h) => norm(h?.url) === hookWant) : [];
      out(`  webhook registered for ${hookWant || '(PUBLIC_URL not set)'}: ${hookWant ? (mine.length ? `yes (${mine[0].webhook_id}${mine[0].enabled === false ? ', DISABLED' : ''})` : 'no') : 'unknown'}`);
      return 0;
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runProvision(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { console.error(String((e as Error).message).replace(/\bam_[A-Za-z0-9]{6,}/g, 'am_[redacted]')); process.exit(1); });
}
