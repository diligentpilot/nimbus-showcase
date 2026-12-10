import type http from 'node:http';
import { parseEmailInboundAsync } from '../channels/email.js';
import { eaWebhookId, emailProviderFromEnv, parseEmailingAgentsWebhook, verifyEaSignature } from '../channels/emailingagents.js';
import { parseWhatsappWebhook, verifyWhatsappChallenge } from '../channels/whatsapp.js';
import { parseVoiceWebhook } from '../channels/voice.js';
import { handleCalcomWebhook } from '../ops/calcom.js';
import { checkLeadsSecret, extractFields, ingestLead, parseIntakeBody } from '../ops/leads-intake.js';
import { verifySarvamSecret, verifySarvamSignature } from '../channels/sarvam.js';
import { acceptInbound, processInbound } from '../messaging/intake.js';
import type { VoiceDelivery } from '../voice/delivery.js';
import type { WorkspaceRuntime } from './workspaces.js';

export interface WorkspaceHookCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  url: URL;
  headers: Record<string, string | undefined>;
  /** Path after `/webhooks/w/<key>/`. */
  hook: string;
  rt: WorkspaceRuntime;
  /** The server (platform) environment: the shared SARVAM_WEBHOOK_SECRET lives here, never in a workspace's own settings. */
  platformEnv?: Record<string, string | undefined>;
  /** Voice campaign delivery and outcomes (unit 7.1). */
  voice?: VoiceDelivery;
  paused: boolean;
  readBody: (req: http.IncomingMessage) => Promise<string>;
  json: (res: http.ServerResponse, status: number, body: unknown) => void;
  track: (p: Promise<unknown>) => void;
}

/**
 * `/webhooks/w/<workspaceKey>/<hook>`: the per-channel webhooks, run against ONE workspace's engine and checked with THAT
 * workspace's own secrets (the key only selects whose secrets apply). Every hook answers 503 while its secret is not set.
 * Returns false when the hook name is unknown (the caller answers 404).
 */
export async function handleWorkspaceWebhook(c: WorkspaceHookCtx): Promise<boolean> {
  const { method, url, headers, rt, res, json, track } = c;
  const env = rt.env;
  const engine = rt.engine;
  const body = async (): Promise<string | null> => { try { return await c.readBody(c.req); } catch { json(res, 413, { error: 'body too large' }); return null; } };

  switch (c.hook) {
    case 'leads': {
      if (method !== 'POST') return false;
      const a = checkLeadsSecret(headers, url.searchParams, env);
      if (a === 'unset') { json(res, 503, { error: 'lead intake disabled: LEADS_WEBHOOK_SECRET not set' }); return true; }
      if (a === 'bad') { json(res, 401, { error: 'unauthorized' }); return true; }
      const raw = await body(); if (raw === null) return true;
      const parsed = parseIntakeBody(raw, headers['content-type']);
      if (!parsed) { json(res, 400, { error: 'send a JSON object or a form-encoded body' }); return true; }
      const r = await ingestLead({ engine, policy: rt.policy }, extractFields(parsed), { defaultSource: 'webhook' });
      if (!r.ok) { json(res, r.status, { error: r.error }); return true; }
      // While the workspace is paused the lead is still created (its wake-up waits); the instant first touch must not fire.
      if (!r.duplicate && r.contactable && r.leadId && !c.paused) track(engine.runWakeupsFor(r.leadId));
      json(res, 200, { lead_id: r.leadId, duplicate: r.duplicate });
      return true;
    }
    case 'whatsapp': {
      if (method === 'GET') {
        if (!env.WHATSAPP_VERIFY_TOKEN) { json(res, 503, { error: 'whatsapp webhook disabled: WHATSAPP_VERIFY_TOKEN not set' }); return true; }
        const ch = verifyWhatsappChallenge(url.searchParams, env as NodeJS.ProcessEnv);
        if (ch === null) { res.writeHead(403); res.end('forbidden'); return true; }
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end(ch);
        return true;
      }
      if (method !== 'POST') return false;
      if (!env.WHATSAPP_APP_SECRET) { json(res, 503, { error: 'whatsapp webhook disabled: WHATSAPP_APP_SECRET not set' }); return true; }
      const raw = await body(); if (raw === null) return true;
      const msgs = parseWhatsappWebhook(raw, headers, env as NodeJS.ProcessEnv);
      try {
        for (const m of msgs) {
          await acceptInbound(engine, {
            channel: 'whatsapp',
            phone: m.phone,
            text: m.text,
            ...(m.messageId ? { providerMessageId: m.messageId } : {}),
          });
        }
      } catch {
        json(res, 500, { error: 'save failed' });
        return true;
      }
      json(res, 200, { ok: true }); // ack after saving, Meta retries on 500
      if (msgs.length) track(processInbound(engine));
      return true;
    }
    case 'emailingagents': {
      if (method !== 'POST') return false;
      if (emailProviderFromEnv(env) !== 'emailingagents' || !env.EA_WEBHOOK_SECRET) { json(res, 503, { error: 'emailingagents webhook disabled: EA_WEBHOOK_SECRET not set' }); return true; }
      const raw = await body(); if (raw === null) return true;
      if (!verifyEaSignature(raw, headers, env)) { json(res, 401, { error: 'bad signature' }); return true; }
      const did = eaWebhookId(headers);
      if (did && rt.seen.ea.has(did)) { json(res, 200, { ok: true }); return true; }
      const evs = parseEmailingAgentsWebhook(raw, headers, env);
      try {
        for (const ev of evs) {
          if (ev.kind === 'received') {
            await acceptInbound(engine, {
              email: ev.email,
              channel: 'email',
              text: ev.text!,
              ...(ev.messageId ? { providerMessageId: ev.messageId } : {}),
              ...(ev.subject ? { subject: ev.subject } : {}),
              meta: { provider: 'emailingagents', ...(ev.threadId ? { threadId: ev.threadId } : {}) },
            });
          }
        }
      } catch {
        json(res, 500, { error: 'save failed' });
        return true;
      }
      if (did) {
        rt.seen.ea.add(did);
        if (rt.seen.ea.size > 5000) rt.seen.ea.delete(rt.seen.ea.values().next().value!);
      }
      json(res, 200, { ok: true });
      track((async () => {
        if (evs.some((e) => e.kind === 'received')) await processInbound(engine);
        for (const ev of evs) {
          try {
            if (ev.kind === 'bounced' || ev.kind === 'complained') {
              let lead = ev.email ? await engine.findLead({ email: ev.email }) : null;
              if (!lead && ev.messageId) {
                const r = await engine.sdb.query<{ lead_id: string }>(
                  `SELECT lead_id FROM events WHERE workspace_id=$WS AND kind='message_sent' AND channel='email' AND payload->>'externalId'=$1 LIMIT 1`, [ev.messageId]);
                if (r[0]) lead = await engine.getLead(r[0].lead_id);
              }
              const addr = ev.email || lead?.email || '';
              if (ev.kind === 'complained') {
                if (addr) await engine.suppress(addr, 'email', 'spam complaint (emailingagents)');
                if (lead) await engine.markDnc(lead.id, 'spam complaint (emailingagents)');
              } else {
                if (addr) await engine.suppress(addr, 'email', 'email bounced (emailingagents)');
                if (lead) await engine.log(lead.id, 'note', 'email', 'system', { text: 'Email bounced; address suppressed.', provider: 'emailingagents', ...(ev.messageId ? { messageId: ev.messageId } : {}) });
              }
            }
          } catch (e) { console.error('[emailingagents webhook] event failed:', ev.kind, String(e)); }
        }
      })());
      return true;
    }
    case 'email': {
      if (method !== 'POST') return false;
      if (!env.RESEND_WEBHOOK_SECRET) { json(res, 503, { error: 'email webhook disabled: RESEND_WEBHOOK_SECRET not set' }); return true; }
      const raw = await body(); if (raw === null) return true;
      let msgs: { email: string; text: string; messageId?: string; subject?: string }[];
      try { msgs = await parseEmailInboundAsync(raw, headers, env as NodeJS.ProcessEnv); } catch { json(res, 400, { error: 'unparseable' }); return true; }
      try {
        for (const m of msgs) {
          await acceptInbound(engine, {
            email: m.email,
            channel: 'email',
            text: m.text,
            ...(m.messageId ? { providerMessageId: m.messageId } : {}),
            ...(m.subject ? { subject: m.subject } : {}),
          });
        }
      } catch {
        json(res, 500, { error: 'save failed' });
        return true;
      }
      json(res, 200, { ok: true, processed: msgs.length });
      if (msgs.length) track(processInbound(engine));
      return true;
    }
    case 'voice': {
      if (method !== 'POST') return false;
      if (!env.BOLNA_WEBHOOK_SECRET) { json(res, 503, { error: 'voice webhook disabled: BOLNA_WEBHOOK_SECRET not set' }); return true; }
      const raw = await body(); if (raw === null) return true;
      const qs = url.searchParams.get('secret');
      const vh = qs ? { ...headers, 'x-webhook-secret': qs } : headers; // Bolna cannot set custom headers
      let call: ReturnType<typeof parseVoiceWebhook>;
      try { call = parseVoiceWebhook(raw, vh, env as NodeJS.ProcessEnv); } catch { json(res, 400, { error: 'unparseable' }); return true; }
      if (!call) { json(res, 200, { ignored: true }); return true; }
      await engine.handleCallEnded(call);
      json(res, 200, { ok: true });
      return true;
    }
    case 'sarvam': {
      // Sarvam call outcomes for this workspace (voice campaigns and one-off calls). The key in the path selects the workspace, the PLATFORM
      // SARVAM_WEBHOOK_SECRET (?secret=, header or bearer) authenticates the caller. Fails closed: no secret on the server = 503, a wrong one = 401.
      if (method !== 'POST') return false;
      const penv = c.platformEnv ?? {};
      if (!penv.SARVAM_WEBHOOK_SECRET || !c.voice) { json(res, 503, { error: 'sarvam webhook disabled: SARVAM_WEBHOOK_SECRET not set' }); return true; }
      if (!verifySarvamSecret(headers, url.searchParams, penv)) { json(res, 401, { error: 'unauthorized' }); return true; }
      const raw = await body(); if (raw === null) return true;
      const sigCheck = verifySarvamSignature(headers, raw, penv);
      // Deliveries from a campaign's own webhook_config arrive WITHOUT signature headers (seen live, 2026-11-28); the URL secret already authenticated this one.
      // A signature that is present must be valid and fresh; one that is absent is accepted on the URL secret alone.
      if (sigCheck === 'mismatch' || sigCheck === 'stale') { console.warn(`[sarvam webhook] signature rejected: ${sigCheck}`); json(res, 401, { error: 'bad signature' }); return true; }
      if (sigCheck === 'missing_headers') console.warn('[sarvam webhook] unsigned delivery accepted on the URL secret');
      try {
        const r = await c.voice.handleWebhook(engine, raw);
        json(res, 200, { ok: true, status: r.status });
      } catch (e) {
        console.error('[sarvam webhook] failed:', String(e));
        json(res, 500, { error: 'processing failed' }); // Sarvam retries; the attempt was handed back, so the retry is processed
      }
      return true;
    }
    case 'calcom': {
      if (method !== 'POST') return false;
      const raw = await body(); if (raw === null) return true;
      const r = await handleCalcomWebhook(engine, raw, headers, env);
      json(res, r.status, r.body);
      return true;
    }
    default:
      return false;
  }
}
