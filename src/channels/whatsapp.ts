import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ChannelAdapter, Lead, SendResult } from '../types.js';

// Official Meta WhatsApp Cloud API only.
// Env: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN,
//      WHATSAPP_API_VERSION (default v25.0), WHATSAPP_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANG (default en),
//      WHATSAPP_TEMPLATE_PARAMS (1 = {{1}} name only, 2 = {{1}} name + {{2}} message; default 2).

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Normalise to E.164 with leading +. 10-digit Indian mobiles (start 6-9) get +91.
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  let d = digits;
  if (!raw.trim().startsWith('+') && d.length === 10 && /^[6-9]/.test(d)) d = '91' + d;
  else if (!raw.trim().startsWith('+') && d.length === 11 && d.startsWith('0') && /^[6-9]/.test(d[1]!)) d = '91' + d.slice(1);
  if (d.length < 8 || d.length > 15) return null;
  return '+' + d;
}

// Template variables may not contain newlines/tabs or runs of 4+ spaces.
function templateSafe(s: string, max = 1000): string {
  return s.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, max);
}

export function createWhatsappAdapter(
  env: NodeJS.ProcessEnv,
  opts?: { hasOpenWindow?: (lead: Lead) => Promise<boolean> },
): ChannelAdapter | null {
  const token = env.WHATSAPP_TOKEN, phoneId = env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) return null;
  const version = env.WHATSAPP_API_VERSION || 'v25.0';
  return {
    channel: 'whatsapp',
    async send(lead: Lead, msg: { subject?: string; body: string }): Promise<SendResult> {
      const to = lead.phone ? normalizePhone(lead.phone) : null;
      if (!to) return { ok: false, error: 'lead has no valid phone' };
      let open = false;
      try { open = opts?.hasOpenWindow ? await opts.hasOpenWindow(lead) : false; } catch { open = false; }

      let payload: Record<string, unknown>;
      if (open) {
        payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to: to.slice(1), type: 'text', text: { preview_url: false, body: msg.body } };
      } else {
        // Outside the 24h customer-service window only an approved template may be sent.
        const name = env.WHATSAPP_TEMPLATE_NAME;
        if (!name) return { ok: false, error: 'outside 24h window and WHATSAPP_TEMPLATE_NAME not set' };
        const first = lead.name.trim().split(/\s+/)[0] || 'there';
        const params = [templateSafe(first, 60)];
        if ((env.WHATSAPP_TEMPLATE_PARAMS ?? '2') !== '1') params.push(templateSafe(msg.body));
        payload = {
          messaging_product: 'whatsapp', recipient_type: 'individual', to: to.slice(1), type: 'template',
          template: {
            name,
            language: { code: env.WHATSAPP_TEMPLATE_LANG || 'en' },
            components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
          },
        };
      }
      try {
        const res = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = (await res.json().catch(() => ({}))) as { messages?: { id?: string }[]; error?: { message?: string; code?: number } };
        if (!res.ok) return { ok: false, error: `whatsapp ${res.status}${data.error?.code ? ` (code ${data.error.code})` : ''}: ${data.error?.message ?? 'error'}`, ...(res.status >= 500 ? { uncertain: true } : {}) };
        const id = data.messages?.[0]?.id;
        if (!id) return { ok: false, error: 'whatsapp: no message id in response' };
        return { ok: true, externalId: id };
      } catch (e) {
        return { ok: false, error: `whatsapp request failed: ${(e as Error).message}`, uncertain: true };
      }
    },
  };
}

// GET handshake: returns the challenge to echo when mode=subscribe and the verify token matches.
export function verifyWhatsappChallenge(query: URLSearchParams, env: NodeJS.ProcessEnv): string | null {
  const expected = env.WHATSAPP_VERIFY_TOKEN;
  const token = query.get('hub.verify_token');
  const challenge = query.get('hub.challenge');
  if (!expected || !token || challenge === null || query.get('hub.mode') !== 'subscribe') return null;
  return safeEq(token, expected) ? challenge : null;
}

export function parseWhatsappWebhook(
  rawBody: string,
  headers: Record<string, string | undefined>,
  env: NodeJS.ProcessEnv,
): { phone: string; text: string; messageId?: string }[] {
  const secret = env.WHATSAPP_APP_SECRET;
  if (!secret) return [];
  let sig: string | undefined;
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'x-hub-signature-256') sig = v;
  if (!sig || !sig.startsWith('sha256=')) return [];
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  if (!safeEq(sig.slice(7), expected)) return [];

  let json: any;
  try { json = JSON.parse(rawBody); } catch { return []; }
  const out: { phone: string; text: string; messageId?: string }[] = [];
  for (const entry of json?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const m of change?.value?.messages ?? []) { // value.statuses (delivery callbacks) ignored
        const phone = typeof m?.from === 'string' ? normalizePhone(m.from.startsWith('+') ? m.from : '+' + m.from) : null;
        if (!phone) continue;
        let text: unknown;
        if (m.type === 'text') text = m.text?.body;
        else if (m.type === 'button') text = m.button?.text ?? m.button?.payload;
        else if (m.type === 'interactive') text = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
        if (typeof text === 'string' && text.trim()) {
          out.push({ phone, text: text.trim(), ...(typeof m.id === 'string' && m.id ? { messageId: m.id } : {}) });
        }
      }
    }
  }
  return out;
}
