import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { createMockClient } from '@/api/mock/client';
import { safeAppPath } from '@/lib/safe-href';
import { ChatStore } from './chat-store';
import { ChatActionsContext, defaultChatActions } from './actions';
import { RenderBlock } from './blocks';
import { blockSummary, isCollapsible } from './blocks/fallback';

const mk = () => createMockClient({ latencyMs: 0, persist: false, chunkDelayMs: 5 });

describe('queueing instead of silent aborts', () => {
  it('a message sent while a turn runs is queued, then sent after it; the running turn is not aborted', async () => {
    const store = new ChatStore(mk());
    await store.init();
    const first = store.send('find new leads');
    await new Promise((r) => setTimeout(r, 1));
    expect(store.getState().running).toBe(true);
    await store.send('what is waiting for me');
    const mid = store.getState().messages;
    expect(mid.find((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text === 'what is waiting for me'))?.queued).toBe(true);
    await first;
    for (let i = 0; i < 200 && (store.getState().running || store.getState().messages.some((m) => m.queued)); i++) await new Promise((r) => setTimeout(r, 10));
    const s = store.getState();
    expect(s.running).toBe(false);
    expect(s.messages.some((m) => m.queued)).toBe(false);
    const assistants = s.messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(2);
    expect(assistants[0]!.status).toBe('done'); // the first answer finished, it was not cut short
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('Stop keeps the partial answer and marks it stopped', async () => {
    const store = new ChatStore(mk());
    await store.init();
    const run = store.send('find new leads');
    await new Promise((r) => setTimeout(r, 1));
    store.stop();
    await run;
    expect(store.getState().messages[1]!.status).toBe('stopped');
  });
});

describe('same-app links only', () => {
  it('accepts known app paths and nothing else', () => {
    expect(safeAppPath('/app/integrations?open=whatsapp')).toBe('/integrations?open=whatsapp');
    expect(safeAppPath('/app/integrations?open=email')).toBe('/integrations?open=email');
    expect(safeAppPath('/app/people')).toBe('/people');
    for (const bad of ['https://evil.example', '//evil.example', '/app/../admin', '/other', 'javascript:alert(1)', '/app/integrations?open=x', '/app/nope', '/app/\\evil']) expect(safeAppPath(bad), bad).toBeNull();
  });
});

describe('cards', () => {
  const checklist = { v: 1 as const, title: 'Ready to start?', progress: { done: 1, total: 2 }, updated: true, items: [{ id: 'people', label: 'People imported', done: true, detail: '12 people' }, { id: 'wa', label: 'WhatsApp', done: false, detail: 'Not connected', changed: true, action: { label: 'Connect', href: '/app/integrations?open=whatsapp' } }], action: { label: 'Connect WhatsApp', href: '/app/integrations?open=whatsapp' } };
  it('setup_checklist shows done and pending items, Updated/Changed markers and a link button', () => {
    render(<MemoryRouter><RenderBlock type="setup_checklist" data={checklist} /></MemoryRouter>);
    expect(screen.getByText('Updated')).toBeInTheDocument();
    expect(screen.getByText('Changed')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 done')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: /Connect/ });
    expect(links.every((l) => l.getAttribute('href') === '/integrations?open=whatsapp')).toBe(true);
  });
  it('a card action with an external href renders no button', () => {
    render(<MemoryRouter><RenderBlock type="notice" data={{ v: 1, level: 'warning', text: 'Careful', action: { label: 'Go', href: 'https://evil.example' } }} /></MemoryRouter>);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Go' })).toBeNull();
  });
  it('an action with a prompt sends it', async () => {
    const sendText = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, sendText }}><RenderBlock type="notice" data={{ v: 1, level: 'warning', text: 'x', action: { label: 'Ask', prompt: 'do it' } }} /></ChatActionsContext.Provider>);
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(sendText).toHaveBeenCalledWith('do it');
  });
  it('an unknown or invalid block shows plain text in a neutral card, never "no card in the app yet"', () => {
    render(<RenderBlock type={'mystery' as never} data={null as never} />);
    expect(screen.getByTestId('block-fallback').textContent).not.toMatch(/no card in the app/i);
  });
  it('lead_table: relative time with the full time on hover, dash for empty cells, status chip, link to the person', () => {
    const iso = new Date(Date.now() - 5 * 60_000).toISOString();
    render(<MemoryRouter><RenderBlock type="lead_table" data={{ v: 1, rows: [{ id: 'l1', name: 'Asha', status: 'ACTIVE', lastActivity: iso }] }} /></MemoryRouter>);
    const t = screen.getAllByText('5 minutes ago')[0]!;
    expect(t.getAttribute('title')).toMatch(/\d{4}/);
    expect(screen.queryByText(iso)).toBeNull();
    expect(screen.getAllByLabelText('none').length).toBeGreaterThan(0); // empty company / note
    expect(screen.getAllByRole('link', { name: 'Asha' })[0]!.getAttribute('href')).toBe('/people?open=l1');
  });
  it('older cards fold to a one-line summary; pending approvals and open questions never fold', () => {
    expect(blockSummary('lead_table', { v: 1, title: 'People table', rows: [{ id: '1', name: 'A', status: 'new' }] })).toBe('People table, 1 person');
    expect(isCollapsible('lead_table', { v: 1, rows: [] })).toBe(true);
    expect(isCollapsible('approval_card', { v: 1, approvalId: 'a', title: 't', channel: 'email', recipient: 'x', body: 'b', status: 'pending' })).toBe(false);
    expect(isCollapsible('setup_form', { v: 1, formId: 'f', title: 't', fields: [], status: 'open' })).toBe(false);
    expect(isCollapsible('prospect_review', {
      v: 1, searchId: 'ps1', query: 'architects', location: 'Pune', status: 'open', source: 'google_places',
      totalFound: 5, matchedCount: 4, selectedCount: 4, maybeCount: 1, duplicateCount: 0, samples: [],
      channels: { whatsapp: 3, call: 4, email: 1, isHeuristic: true }, estimatedCostInr: 3,
      remainingDailySearches: 19, remainingDailyAdds: 200, dndHeadsUp: 'Cold DND notice',
    })).toBe(false);
    expect(isCollapsible('prospect_review', {
      v: 1, searchId: 'ps1', query: 'architects', location: 'Pune', status: 'added', source: 'google_places',
      totalFound: 5, matchedCount: 4, selectedCount: 4, maybeCount: 1, duplicateCount: 0, addedCount: 4, samples: [],
      channels: { whatsapp: 3, call: 4, email: 1, isHeuristic: true }, estimatedCostInr: 3,
      remainingDailySearches: 19, remainingDailyAdds: 196, dndHeadsUp: 'Cold DND notice',
    })).toBe(true);
  });

  it('prospect_review renders sample businesses, Maybe/Updated badges, channel counts, DND heads-up, and actions', async () => {
    const sendText = vi.fn();
    render(
      <ChatActionsContext.Provider value={{ ...defaultChatActions, sendText }}>
        <RenderBlock
          type="prospect_review"
          data={{
            v: 1,
            updated: true,
            searchId: 'ps_1',
            query: 'commercial architects',
            location: 'Pune',
            status: 'open',
            source: 'google_places',
            totalFound: 14,
            matchedCount: 10,
            selectedCount: 11,
            maybeCount: 1,
            duplicateCount: 2,
            samples: [
              {
                id: 'c1',
                name: 'Acme Architects',
                area: 'Pune, Maharashtra',
                website: 'https://acmearch.example',
                phone: '+919000000001',
                match: 'maybe',
                confidence: 'medium',
                matchReason: 'Mixed residential and commercial work.',
                channels: ['whatsapp', 'call'],
              },
            ],
            channels: { whatsapp: 8, call: 11, email: 3, isHeuristic: true },
            estimatedCostInr: 4.1,
            remainingDailySearches: 19,
            remainingDailyAdds: 200,
            dndHeadsUp: 'These are cold contacts. Calls to numbers on the DND registry can be a problem.',
            actions: [{ label: 'Add these 11 people', prompt: 'Add selected prospects from ps_1' }],
          }}
        />
      </ChatActionsContext.Provider>,
    );

    expect(screen.getByText('Updated')).toBeInTheDocument();
    expect(screen.getByText('Maybe')).toBeInTheDocument();
    expect(screen.getByText(/2 already in your people/i)).toBeInTheDocument();
    expect(screen.getByText('Acme Architects')).toBeInTheDocument();
    expect(screen.getByText(/WhatsApp: 8/)).toBeInTheDocument();
    expect(screen.getByText(/DND registry/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add these 11 people' }));
    expect(sendText).toHaveBeenCalledWith('Add selected prospects from ps_1');
  });
});
