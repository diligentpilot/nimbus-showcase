import type { ChannelAdapter, Lead, LeadContext, SendResult } from '../types.js';
import { buildVoicePrompt, callVariables, voiceAgentDefinition } from '../voice/agent.js';
import { parseVoiceWebhook } from '../voice/webhook.js';

export { buildVoicePrompt, voiceAgentDefinition, parseVoiceWebhook };

const BOLNA_BASE = 'https://api.bolna.ai';

// The only place that knows Bolna's outbound-call request/response shape (POST /call, verified from docs).
export function buildCallRequest(lead: Lead, objective: string, ctx: LeadContext, env: NodeJS.ProcessEnv): Record<string, unknown> {
  return {
    agent_id: env.BOLNA_AGENT_ID,
    recipient_phone_number: lead.phone,
    ...(env.VOICE_FROM_NUMBER ? { from_phone_number: env.VOICE_FROM_NUMBER } : {}),
    // lead_id rides along in user_data (Bolna has no separate metadata field in the documented call API).
    user_data: callVariables(ctx, objective, env),
  };
}

export function createVoiceAdapter(env: NodeJS.ProcessEnv): ChannelAdapter | null {
  const apiKey = env.BOLNA_API_KEY;
  const agentId = env.BOLNA_AGENT_ID;
  if (!apiKey || !agentId) return null;
  const base = env.BOLNA_API_BASE || BOLNA_BASE;

  return {
    channel: 'voice',
    async send(): Promise<SendResult> {
      return { ok: false, error: 'voice adapter cannot send messages' };
    },
    async placeCall(lead, objective, ctx): Promise<SendResult> {
      if (!lead.phone) return { ok: false, error: 'lead has no phone number' };
      try {
        const res = await fetch(`${base}/call`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(buildCallRequest(lead, objective, ctx, env)),
        });
        const text = await res.text();
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
        if (!res.ok) {
          const msg = typeof body.message === 'string' ? body.message : text.slice(0, 200);
          const retry = body.retry_after_seconds ? ` (retry after ${body.retry_after_seconds}s)` : '';
          return { ok: false, error: `bolna ${res.status}: ${msg}${retry}` };
        }
        const id = body.execution_id;
        if (typeof id !== 'string') return { ok: false, error: 'bolna response missing execution_id' };
        return { ok: true, externalId: id };
      } catch (e) {
        return { ok: false, error: `bolna request failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  };
}
