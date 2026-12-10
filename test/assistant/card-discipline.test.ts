import { describe, it, expect } from 'vitest';
import { mkBlock, parseBlock, isSafeAppHref, type Block } from '../../src/assistant/blocks.js';
import { blockHash, CardDiscipline, askedForTwo } from '../../src/assistant/card-discipline.js';
import { buildSystemPrompt } from '../../src/assistant/prompt.js';
import { composePacks } from '../../src/assistant/packs/index.js';
import { blockToWeb } from '../../src/assistant/wire/stream.js';

const table = (lastActivity?: string, name = 'Asha') => mkBlock('lead_table', { title: 'People', rows: [{ leadId: 'l1', name, status: 'NEW', ...(lastActivity ? { lastActivity } : {}) }], total: 1 });
const list = (done: boolean) => mkBlock('setup_checklist', { title: 'Ready?', progress: { done: done ? 2 : 1, total: 2 }, items: [{ id: 'a', label: 'People', done: true }, { id: 'w', label: 'WhatsApp', done }] });

describe('card discipline', () => {
  it('drops a card identical to one sent recently; relative times do not count as a change', () => {
    const d = new CardDiscipline([table('2026-11-26T10:00:00Z')], 'show people');
    expect(d.admit(table('2026-11-26T10:05:00Z'))).toBeNull();
    expect(blockHash(table('a'))).toBe(blockHash(table('b')));
  });
  it('sends a changed card marked updated, with changed checklist items flagged', () => {
    const d = new CardDiscipline([list(false)], 'am I ready');
    const out = d.admit(list(true)) as Extract<Block, { type: 'setup_checklist' }>;
    expect(out.updated).toBe(true);
    expect(out.items.filter((i) => i.changed).map((i) => i.id)).toEqual(['w']);
    expect((blockToWeb(out).data as any).updated).toBe(true);
  });
  it('allows one data card per turn, two when the owner asked for two things; flow cards are never cut', () => {
    const chart = (t: string) => mkBlock('chart', { kind: 'bar', title: t, points: [{ label: 'a', value: 1 }] });
    const one = new CardDiscipline([], 'show me the chart');
    expect(one.admit(chart('a'))).not.toBeNull(); expect(one.admit(chart('b'))).toBeNull();
    const two = new CardDiscipline([], 'show me the chart and the people');
    expect(two.admit(chart('a'))).not.toBeNull(); expect(two.admit(chart('b'))).not.toBeNull(); expect(two.admit(chart('c'))).toBeNull();
    const flow = new CardDiscipline([], 'x');
    flow.admit(chart('a'));
    expect(flow.admit(mkBlock('notice', { level: 'warning', text: 'careful' }))).not.toBeNull();
    expect(askedForTwo('is it ready? and help me with WhatsApp')).toBe(true);
    expect(askedForTwo('how many people')).toBe(false);
  });
});

describe('same-app hrefs', () => {
  it('validates button hrefs on checklist and notice blocks', () => {
    expect(isSafeAppHref('/app/integrations?open=whatsapp')).toBe(true);
    for (const bad of ['https://x.com', '//x.com', '/app/../x', '/integrations', '/app/integrations?open=evil', 'javascript:1']) expect(isSafeAppHref(bad), bad).toBe(false);
    const bad = parseBlock({ type: 'notice', level: 'info', text: 'x', action: { label: 'Go', href: 'https://evil.example' } });
    expect(bad.ok).toBe(false);
    expect(parseBlock({ type: 'notice', level: 'info', text: 'x', action: { label: 'Go', href: '/app/integrations?open=email' } }).ok).toBe(true);
    expect(parseBlock({ type: 'notice', level: 'info', text: 'x', action: { label: 'Go', href: '/app/people', prompt: 'p' } }).ok).toBe(false);
  });
});

describe('prompt rules', () => {
  it('carries the speed, answer and card rules and stays compact', () => {
    const p = buildSystemPrompt({ packs: composePacks().packs, role: 'owner', snapshot: 'WORKSPACE SNAPSHOT (trusted server data)' });
    for (const needle of ['ONE step', 'Never call propose_agent, import_leads', '2 to 5 sentences', 'WORKSPACE SNAPSHOT', 'check_readiness', 'which one']) expect(p).toContain(needle);
    for (const needle of ['job_update', 'diagnose_job', 'report_gap']) expect(p).toContain(needle); // unit 6.7: the job ledger and never-stuck rules
    expect(p.length).toBeLessThan(15000); // INTENTIONALLY CHANGED (units 11.2-19 and the research toolkit: was 14200; the reply, mission, social and research rules in the outreach pack bring it to about 14.6k characters). Earlier: (unit 8.3: was 12500; the prospect narrowing and no-double-listing rules add about 1.6k characters). Earlier: (unit 6.7): was 9000 (job ledger rules); unit 6.11: was 11000 (edit in place, one card and honest diagnosis rules add about 1.4k characters)
  });
});
