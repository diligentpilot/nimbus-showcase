import { describe, expect, it } from 'vitest';
import type { UIMessage } from '@/api/chat-types';
import { WELCOME_OPTIONS, homeChips, openCardKind, stageOf } from './chips';

const asst = (parts: UIMessage['parts']): UIMessage => ({ id: 'a', role: 'assistant', createdAt: '', parts, status: 'done' });

describe('home chips', () => {
  it('lead with Go through it (peach pip) when something needs the owner', () => {
    expect(homeChips({ needsYou: 2, running: false, openCard: false }).map((c) => c.label)).toEqual(['Go through it', 'Create an agent', 'Show replies']);
    expect(homeChips({ needsYou: 2, running: false, openCard: false })[0]!.pip).toBe(true);
  });
  it('offer What can you do? when nothing needs the owner', () => {
    expect(homeChips({ needsYou: 0, running: false, openCard: false }).map((c) => c.label)).toEqual(['Show replies', 'Create an agent', 'What can you do?']);
  });
  it('hide while Nimbus is working or a card waits for an answer', () => {
    expect(homeChips({ needsYou: 2, running: true, openCard: false })).toEqual([]);
    expect(homeChips({ needsYou: 2, running: false, openCard: true })).toEqual([]);
  });
});

describe('openCardKind', () => {
  it('sees approval, plan, setup and test-run cards that still wait', () => {
    expect(openCardKind([asst([{ type: 'tool', toolCallId: 'c', toolName: 'request_approval', label: 'x', access: 'write', state: 'approval-requested' }])])).toBe('approval');
    expect(openCardKind([asst([{ type: 'data-plan_card', id: 'p', data: { v: 1, planId: 'p', name: 'n', steps: [], stopWhen: [], status: 'draft' } }])])).toBe('plan');
    expect(openCardKind([asst([{ type: 'data-plan_card', id: 'p', data: { v: 1, planId: 'p', name: 'n', steps: [], stopWhen: [], status: 'approved' } }])])).toBeNull();
    expect(openCardKind([asst([{ type: 'data-test_run_preview', id: 't', data: { v: 1, runId: 'r', agentName: 'a', people: [], totalPeople: 0, messages: [], status: 'started' } }])])).toBeNull();
  });
  it('is null for plain text and an empty thread', () => {
    expect(openCardKind([])).toBeNull();
    expect(openCardKind([asst([{ type: 'text', text: 'hi' }])])).toBeNull();
  });
});

describe('adaptive chips (unit 6.6)', () => {
  it('before any person exists the first chip is Import my people; after, Create an agent; with an agent running, How is it going?', () => {
    expect(homeChips({ needsYou: 0, running: false, openCard: false, stage: 'noPeople' })[0]!.label).toBe('Import my people');
    expect(homeChips({ needsYou: 0, running: false, openCard: false, stage: 'noAgent' })[0]!.label).toBe('Create an agent');
    expect(homeChips({ needsYou: 0, running: false, openCard: false, stage: 'running' })[0]!.label).toBe('How is it going?');
    expect(homeChips({ needsYou: 2, running: false, openCard: false, stage: 'running' })[0]!.label).toBe('Go through it'); // something needing the owner still leads
  });
  it('stage follows the facts', () => {
    expect(stageOf({ people: 0, agents: 0, running: 0 })).toBe('noPeople');
    expect(stageOf({ people: 5, agents: 0, running: 0 })).toBe('noAgent');
    expect(stageOf({ people: 5, agents: 1, running: 1 })).toBe('running');
  });
  it('the welcome offers exactly three options', () => {
    expect(WELCOME_OPTIONS.map((c) => c.label)).toEqual(['Reach out to people', 'Connect WhatsApp or email', 'Just look around']);
  });
});
