import { fileURLToPath } from 'node:url';
import { createEmailingAgentsAdapter, eaConfig } from '../channels/emailingagents.js';
import type { Lead } from '../types.js';

// Checks the emailingagents setup. Dry-run by default: only GET requests. Sends ONE real test email only with --send-to <addr> --yes.
// Run: npx tsx --env-file=.env src/cli/ea-check.ts [--send-to you@example.com --yes]
// Never prints the API key or the webhook secret.

type Env = Record<string, string | undefined>;

export async function runEaCheck(env: Env, argv: string[], opts: { fetch?: typeof fetch; log?: (s: string) => void } = {}): Promise<number> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const doFetch = opts.fetch ?? fetch;
  const cfg = eaConfig(env);
  let problems = 0;
  const bad = (s: string) => { problems++; log(`FAIL  ${s}`); };
  const ok = (s: string) => log(`ok    ${s}`);
  const warn = (s: string) => log(`WARN  ${s}`);

  const si = argv.indexOf('--send-to');
  const sendTo = si >= 0 ? argv[si + 1] : undefined;
  const yes = argv.includes('--yes');

  for (const p of cfg.problems) bad(p);
  if (!cfg.apiKey || !cfg.inboxId) return 1;
  log(`Base URL: ${cfg.baseUrl}`);

  const get = async (path: string) => {
    try {
      const res = await doFetch(`${cfg.baseUrl}${path}`, { headers: { Authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(20_000) });
      let data: any = null;
      try { data = JSON.parse(await res.text()); } catch { /* not json */ }
      return { status: res.status, data };
    } catch (e) {
      return { status: 0, data: { message: String((e as Error).message).split(cfg.apiKey!).join('[redacted]') } };
    }
  };
  const why = (r: { status: number; data: any }) => `${r.status || 'network error'} ${r.data?.code ?? ''} ${r.data?.message ?? ''}`.trim();

  // 1. key + inbox
  const inbox = await get(`/v0/inboxes/${encodeURIComponent(cfg.inboxId)}`);
  if (inbox.status === 200) {
    ok(`API key works. Inbox ${inbox.data?.inbox_id ?? cfg.inboxId} sends from: ${inbox.data?.email ?? '(address not returned)'}${inbox.data?.status ? ` (status ${inbox.data.status})` : ''}`);
    if (inbox.data?.status && inbox.data.status !== 'active') bad('the inbox is not active: sends will fail with 403 inbox_paused');
    if (inbox.data?.inbox_id && inbox.data.inbox_id !== cfg.inboxId) warn(`EA_INBOX_ID is "${cfg.inboxId}" but webhook events carry inbox_id "${inbox.data.inbox_id}". Set EA_INBOX_ID=${inbox.data.inbox_id} so events match.`);
    if (inbox.data?.email && !env.EA_INBOX_EMAIL) warn(`Set EA_INBOX_EMAIL=${inbox.data.email} so mail from our own inbox is ignored.`);
  } else if (inbox.status === 401) bad('API key rejected (401): wrong or revoked key');
  else if (inbox.status === 404) bad('inbox not found (404): wrong EA_INBOX_ID, or the key is scoped to another pod/inbox');
  else if (inbox.status === 403) bad(`key lacks the inbox_read permission (${why(inbox)})`);
  else bad(`could not read the inbox: ${why(inbox)}`);

  // 2. usage (needs an unrestricted key; tolerate 403)
  const usage = await get('/v0/billing/usage');
  if (usage.status === 200) {
    const d = usage.data ?? {};
    ok(`plan: ${d.plan ?? d.plan_name ?? '?'}; limits ${JSON.stringify(d.limits ?? {})}; usage ${JSON.stringify(d.usage ?? {})}`);
  } else if (usage.status === 403 || usage.status === 404) log('skip  billing/usage needs an unrestricted organization key; not available to this key (fine)');
  else warn(`billing/usage: ${why(usage)}`);

  // 3. webhooks
  const want = `${(env.PUBLIC_URL ?? '').replace(/\/+$/, '')}/webhooks/emailingagents`;
  const wh = await get('/v0/webhooks');
  if (wh.status === 200) {
    const list: any[] = Array.isArray(wh.data?.webhooks) ? wh.data.webhooks : [];
    const mine = list.filter((w) => typeof w?.url === 'string' && w.url.replace(/\/+$/, '') === want);
    if (!mine.length) warn(`no webhook points at ${want}. Replies, bounces and complaints will not reach this app. Create one for message.received, message.bounced, message.complained.`);
    else {
      const types = (w: any) => (Array.isArray(w.event_types) ? w.event_types : []) as string[];
      if (!mine.some((w) => w.enabled !== false && types(w).includes('message.received'))) warn('the webhook exists but is disabled or does not include message.received');
      else ok(`webhook found for ${want}`);
      for (const t of ['message.bounced', 'message.complained']) if (!mine.some((w) => types(w).includes(t))) warn(`webhook does not subscribe to ${t}`);
    }
  } else if (wh.status === 403) warn('key lacks webhook_read: cannot check the webhook (add webhook_read or check the dashboard)');
  else warn(`could not list webhooks: ${why(wh)}`);
  if (!env.EA_WEBHOOK_SECRET) warn('EA_WEBHOOK_SECRET is not set: POST /webhooks/emailingagents answers 503 and nothing inbound is processed');

  // 4. optional real send
  if (sendTo) {
    if (!yes) log(`dry-run: would send ONE test email to ${sendTo}. Add --yes to really send it.`);
    else if (problems) log('not sending: fix the FAIL lines first');
    else {
      const adapter = createEmailingAgentsAdapter(env, { fetch: doFetch })!;
      const lead = { id: 'ea-check', name: 'ea-check', email: sendTo, phone: null } as unknown as Lead;
      const r = await adapter.send(lead, {
        subject: 'Test from GTM Agents (emailingagents)',
        body: `This is a test email sent at ${new Date().toISOString()} to check delivery, the unsubscribe headers and inbox placement. No reply is needed.`,
      });
      if (r.ok) ok(`test email sent, message id ${r.externalId}`);
      else bad(`test send failed: ${r.error}`);
    }
  } else log('dry-run: no email sent (use --send-to you@example.com --yes to send one test email)');

  log(problems ? `\n${problems} problem(s) found.` : '\nNo blocking problems.');
  return problems ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runEaCheck(process.env, process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { console.error(String((e as Error).message)); process.exit(1); });
}
