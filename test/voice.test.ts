import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVoiceAdapter, buildVoicePrompt, parseVoiceWebhook, voiceAgentDefinition } from '../src/channels/voice.js';
import type { Lead, LeadContext } from '../src/types.js';

const lead: Lead = { id: 'L1', name: 'Asha', company: 'Acme', email: null, phone: '+919876543210', status: 'ACTIVE', attrs: {}, consent: 'cold', createdAt: '2026-01-01T00:00:00Z' };
const ctx: LeadContext = { lead, timeline: [], now: '2026-10-31T10:00:00Z', stepsDone: { email: 1, whatsapp: 0, voice: 0 }, channelsAvailable: ['voice'], playbook: 'We sell widgets.' };
const env = { BOLNA_API_KEY: 'k', BOLNA_AGENT_ID: 'agent-1', VOICE_FROM_NUMBER: '+918000000000', FOUNDER_NAME: 'Ravi', COMPANY_NAME: 'Widgets Co' };

afterEach(() => vi.unstubAllGlobals());

describe('adapter', () => {
  it('returns null when keys missing', () => {
    expect(createVoiceAdapter({})).toBeNull();
    expect(createVoiceAdapter({ BOLNA_API_KEY: 'k' })).toBeNull();
  });
  it('send is unsupported', async () => {
    expect(await createVoiceAdapter(env)!.send(lead, { body: 'x' })).toEqual({ ok: false, error: 'voice adapter cannot send messages' });
  });
  it('places call with expected request', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ message: 'done', status: 'queued', execution_id: 'ex-1' }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    const r = await createVoiceAdapter(env)!.placeCall!(lead, 'book a demo', ctx);
    expect(r).toEqual({ ok: true, externalId: 'ex-1' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.bolna.ai/call');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ agent_id: 'agent-1', recipient_phone_number: '+919876543210', from_phone_number: '+918000000000' });
    expect(body.user_data).toMatchObject({ lead_id: 'L1', lead_name: 'Asha', company: 'Acme', objective: 'book a demo', founder_name: 'Ravi' });
  });
  it('maps errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 400, message: 'invalid phone' }), { status: 400 })));
    const a = createVoiceAdapter(env)!;
    expect(await a.placeCall!(lead, 'o', ctx)).toEqual({ ok: false, error: 'bolna 400: invalid phone' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom'); }));
    expect((await a.placeCall!(lead, 'o', ctx)).error).toContain('boom');
    expect((await a.placeCall!({ ...lead, phone: null }, 'o', ctx)).ok).toBe(false);
  });
});

const payload = (o: Record<string, unknown>) => JSON.stringify({ status: 'completed', transcript: 'assistant: Namaste\nuser: haan boliye', conversation_duration: 42, user_data: { lead_id: 'L1' }, ...o });

describe('webhook', () => {
  it('answered call', () => {
    expect(parseVoiceWebhook(payload({}), {}, {})).toEqual({ leadId: 'L1', transcript: 'assistant: Namaste\nuser: haan boliye', answered: true, durationSec: 42 });
  });
  it('lead id from context_details', () => {
    const p = JSON.stringify({ status: 'completed', transcript: 'user: hi', context_details: { recipient_data: { lead_id: 'L9' } } });
    expect(parseVoiceWebhook(p, {}, {})?.leadId).toBe('L9');
  });
  it('unanswered statuses and voicemail', () => {
    for (const s of ['no-answer', 'busy', 'failed']) {
      expect(parseVoiceWebhook(payload({ status: s, transcript: '' }), {}, {})?.answered).toBe(false);
    }
    expect(parseVoiceWebhook(payload({ answered_by_voice_mail: true }), {}, {})?.answered).toBe(false);
  });
  it('ignores non-terminal / invalid', () => {
    expect(parseVoiceWebhook(payload({ status: 'in-progress' }), {}, {})).toBeNull();
    expect(parseVoiceWebhook('not json', {}, {})).toBeNull();
    expect(parseVoiceWebhook(JSON.stringify({ status: 'completed' }), {}, {})).toBeNull();
  });
  it('dnc from extraction and from user speech only', () => {
    expect(parseVoiceWebhook(payload({ extracted_data: { dnc_requested: true } }), {}, {})?.dncRequested).toBe(true);
    expect(parseVoiceWebhook(payload({ transcript: 'assistant: ok\nuser: please dobara call mat karo' }), {}, {})?.dncRequested).toBe(true);
    expect(parseVoiceWebhook(payload({ transcript: 'user: मुझे फोन मत करो' }), {}, {})?.dncRequested).toBe(true);
    expect(parseVoiceWebhook(payload({ transcript: "user: don't call me again" }), {}, {})?.dncRequested).toBe(true);
    // agent's own words do not count
    expect(parseVoiceWebhook(payload({ transcript: "assistant: if you say do not call we stop\nuser: sure tell me more" }), {}, {})?.dncRequested).toBeUndefined();
  });
  it('booked', () => {
    const r = parseVoiceWebhook(payload({ extracted_data: { booked_at: '2026-11-05T15:00:00+05:30' } }), {}, {});
    expect(r?.bookedAt).toBe('2026-11-05T09:30:00.000Z');
    expect(parseVoiceWebhook(payload({ extracted_data: JSON.stringify({ booked_at: 'garbage' }) }), {}, {})?.bookedAt).toBeUndefined();
  });
  it('verifies secret', () => {
    const e = { BOLNA_WEBHOOK_SECRET: 's3cret' };
    expect(parseVoiceWebhook(payload({}), {}, e)).toBeNull();
    expect(parseVoiceWebhook(payload({}), { 'x-webhook-secret': 'wrong' }, e)).toBeNull();
    expect(parseVoiceWebhook(payload({}), { 'X-Webhook-Secret': 's3cret' }, e)).not.toBeNull();
  });
});

describe('prompt/agent', () => {
  it('has disclosure, DNC tool, booking, objective', () => {
    const p = buildVoicePrompt(ctx, 'follow up on pricing email');
    expect(p).toMatch(/AI (voice )?assistant/);
    expect(p).toContain('trigger_dnc');
    expect(p).toContain('book_slot');
    expect(p).toContain('20-minute');
    expect(p).toContain('follow up on pricing email');
    expect(p).toContain('Asha');
  });
  it('agent definition shape', () => {
    const d = voiceAgentDefinition({ ...env, SARVAM_VOICE: 'meera' }) as any;
    expect(d.agent_prompts.task_1.system_prompt).toContain('{objective}');
    expect(d.agent_config.tasks[0].tools_config.synthesizer.provider_config.voice).toBe('meera');
    expect(d.agent_config.tasks[0].tools_config.api_tools.tools.map((t: any) => t.name)).toEqual(['book_slot', 'trigger_dnc']);
  });
});
