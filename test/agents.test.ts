import { describe, expect, it } from 'vitest';
import { makeStrategist } from '../src/agents/strategist.js';
import { makeTriage } from '../src/agents/triage.js';
import { makeWriter } from '../src/agents/writer.js';
import { createAgents } from '../src/agents/index.js';
import { MockLLM } from '../src/llm/mock.js';
import { parseGemini } from '../src/llm/gemini.js';
import type { LeadContext } from '../src/types.js';

const NOW = '2026-11-02T05:00:00.000Z';
function ctx(over: Partial<LeadContext> = {}): LeadContext {
  return {
    lead: { id: 'l1', name: 'Asha Rao', company: 'Acme', email: 'a@acme.in', phone: '+919876543210', status: 'ACTIVE', attrs: {}, consent: 'cold', createdAt: NOW },
    timeline: [{ id: 1, leadId: 'l1', ts: NOW, kind: 'lead_created', channel: null, direction: 'system', payload: {} }],
    now: NOW,
    stepsDone: { email: 0, whatsapp: 0, voice: 0 },
    channelsAvailable: ['email', 'whatsapp'],
    playbook: 'We help SMEs automate follow-ups.',
    ...over,
  };
}

describe('strategist', () => {
  it('turns valid tool calls into actions', async () => {
    const llm = new MockLLM({
      text: 'intro email first',
      toolCalls: [
        { name: 'send_message', args: { channel: 'email', intent: 'intro' } },
        { name: 'schedule_wake', args: { at: '2026-11-03T05:00:00.000Z', reason: 'follow up' } },
      ],
    });
    const d = await makeStrategist(llm)(ctx());
    expect(d.actions.map((a) => a.type)).toEqual(['send_message', 'schedule_wake']);
  });

  it('drops hallucinated / unavailable channels and adds a wake', async () => {
    const llm = new MockLLM({
      toolCalls: [
        { name: 'send_message', args: { channel: 'telegram', intent: 'x' } },
        { name: 'place_call', args: { objective: 'call' } }, // voice not available
        { name: 'send_message', args: { channel: 'whatsapp', intent: 'hi' } },
      ],
    });
    const d = await makeStrategist(llm)(ctx());
    expect(d.actions).toHaveLength(2);
    expect(d.actions[0]).toMatchObject({ type: 'send_message', channel: 'whatsapp' });
    expect(d.actions[1].type).toBe('schedule_wake');
  });

  it('falls back to baseline when the LLM throws or returns nothing valid', async () => {
    const a = await makeStrategist(new MockLLM(new Error('boom')))(ctx());
    expect(a.rationale).toMatch(/^baseline/);
    const b = await makeStrategist(new MockLLM({ toolCalls: [{ name: 'nope', args: {} }] }))(ctx());
    expect(b.rationale).toMatch(/^baseline/);
  });

  it('mark_dnc wins over other actions', async () => {
    const llm = new MockLLM({
      toolCalls: [{ name: 'send_message', args: { channel: 'email', intent: 'x' } }, { name: 'mark_dnc', args: { reason: 'asked to stop' } }],
    });
    const d = await makeStrategist(llm)(ctx());
    expect(d.actions).toEqual([{ type: 'mark_dnc', reason: 'asked to stop' }]);
  });
});

describe('triage', () => {
  const stops = ['please stop', 'mujhe call mat karo', 'WhatsApp pe msg mat bhejna', 'मुझे परेशान मत करो', 'number hata do', 'bas karo, band karo'];
  for (const s of stops) {
    it(`dnc: ${s}`, async () => {
      const llm = new MockLLM({ text: JSON.stringify({ intent: 'interested', note: 'x' }) });
      expect((await makeTriage(llm)(s, 'whatsapp', ctx())).intent).toBe('dnc');
    });
  }
  it('uses LLM for non-stop text and falls back to unclear', async () => {
    const t = makeTriage(new MockLLM({ text: JSON.stringify({ intent: 'interested', note: 'asks for demo' }) }));
    expect((await t('haan, demo dikhao kal', 'email', ctx())).intent).toBe('interested');
    const f = makeTriage(new MockLLM(new Error('down')));
    expect((await f('hmm', 'email', ctx())).intent).toBe('unclear');
    const g = makeTriage(new MockLLM({ text: 'not json' }));
    expect((await g('hmm', 'email', ctx())).intent).toBe('unclear');
  });
});

describe('writer', () => {
  const wa = { type: 'send_message', channel: 'whatsapp', intent: 'intro' } as const;
  it('strips links from first WhatsApp and adds opt-out', async () => {
    const llm = new MockLLM({ text: JSON.stringify({ body: 'Hi Asha, see https://acme.com/case for details. Free for a call?' }) });
    const r = await makeWriter(llm)(ctx(), wa);
    expect(r.body).not.toMatch(/https?:|acme\.com/);
    expect(r.body).toContain('Reply STOP to opt out');
  });
  it('no opt-out forced after the first touch on a channel', async () => {
    const llm = new MockLLM({ text: JSON.stringify({ body: 'Following up, any thoughts?' }) });
    const r = await makeWriter(llm)(ctx({ stepsDone: { email: 0, whatsapp: 1, voice: 0 } }), wa);
    expect(r.body).not.toContain('STOP');
  });
  it('falls back to template (with opt-out) on LLM failure and on overlong drafts', async () => {
    const r = await makeWriter(new MockLLM(new Error('x')))(ctx(), wa);
    expect(r.body).toContain('Reply STOP to opt out');
    const long = await makeWriter(new MockLLM({ text: JSON.stringify({ body: 'word '.repeat(200) }) }))(ctx(), wa);
    expect(long.body.split(/\s+/).length).toBeLessThan(60);
  });
  it('email gets a subject', async () => {
    const r = await makeWriter(new MockLLM(new Error('x')))(ctx(), { type: 'send_message', channel: 'email', intent: 'intro' });
    expect(r.subject).toBeTruthy();
    expect(r.body).toContain('Reply STOP to opt out');
  });
});

describe('misc', () => {
  it('createAgents returns {} without key', () => {
    expect(createAgents({})).toEqual({});
  });
  it('parseGemini extracts text and function calls', () => {
    const r = parseGemini({ candidates: [{ content: { parts: [{ text: 'hi' }, { functionCall: { name: 'complete', args: { reason: 'x' } } }] } }] });
    expect(r.text).toBe('hi');
    expect(r.toolCalls).toEqual([{ name: 'complete', args: { reason: 'x' } }]);
  });
});

import { vertexUrl, geminiFromEnv } from '../src/llm/gemini.js';
describe('vertex backend', () => {
  it('builds global and regional urls', () => {
    expect(vertexUrl('p1', 'global', 'gemini-3.8-flash')).toBe('https://aiplatform.googleapis.com/v1/projects/p1/locations/global/publishers/google/models/gemini-3.8-flash:generateContent');
    expect(vertexUrl('p1', 'asia-south1', 'm')).toContain('https://asia-south1-aiplatform.googleapis.com/v1/projects/p1/locations/asia-south1/');
  });
  it('needs a project, and the api-key path is unchanged', () => {
    expect(geminiFromEnv({ GEMINI_BACKEND: 'vertex' } as any, 'fast')).toBeUndefined();
    expect(geminiFromEnv({ GEMINI_BACKEND: 'vertex', GOOGLE_CLOUD_PROJECT: 'p' } as any, 'fast')).toBeDefined();
    expect(geminiFromEnv({ GEMINI_API_KEY: 'k' } as any, 'fast')).toBeDefined();
    expect(geminiFromEnv({} as any, 'fast')).toBeUndefined();
  });
});
