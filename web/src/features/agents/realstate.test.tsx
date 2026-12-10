import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { RealState } from './parts';
import type { Agent } from '@/api/types';

const base = { id: 'a1', name: 'Meal reminder', status: 'running', next: { at: null, messageNumber: null, waitingForYou: 0, text: 'Nobody is in it yet', holds: [] }, people: { inFlow: 0, ever: 0 }, lastSendAt: null } as unknown as Agent;
const show = (a: Agent) => render(<MemoryRouter><RealState agent={a} /></MemoryRouter>);

describe('the agent\'s real state (unit 6.11)', () => {
  it('says "Nobody is in it" in red with a one-tap Add people', () => {
    show(base);
    expect(screen.getByTestId('nobody')).toHaveTextContent(/Nobody is in it/);
    expect(screen.getByRole('link', { name: 'Add people' })).toHaveAttribute('href', '/people');
    expect(screen.getByTestId('last-send')).toHaveTextContent('Nothing sent yet');
  });
  it('says everyone has finished (not a red problem, no repeated line) when people were in it and are all done', () => {
    show({ ...base, people: { inFlow: 0, ever: 2 }, lastSendAt: '2026-11-27T05:00:00Z' });
    expect(screen.getByTestId('finished')).toHaveTextContent('Everyone has finished (2 people)');
    expect(screen.queryByTestId('nobody')).toBeNull();
    expect(screen.queryByTestId('next-send')).toBeNull();
    expect(screen.getByTestId('last-send')).toHaveTextContent(/Last send/);
  });
  it('shows people in the flow, the next send, the last send, holds and an Edit action', () => {
    show({ ...base, people: { inFlow: 2, ever: 3 }, lastSendAt: '2026-11-02T05:00:00Z', next: { at: '2026-11-02T08:00:00Z', messageNumber: 2, waitingForYou: 0, text: 'Next message today 13:30', holds: [{ leadId: 'l', person: 'P', messageNumber: 2, until: '2026-11-02T08:00:00Z', reason: 'r', rule: null, text: 't' }] } } as Agent);
    expect(screen.getByTestId('people')).toHaveTextContent('2 in the flow, 3 ever');
    expect(screen.getByTestId('next-send')).toHaveTextContent('Next message today 13:30');
    expect(screen.getByTestId('last-send')).toHaveTextContent(/Last send/);
    expect(screen.getByTestId('holds')).toHaveTextContent('1 held');
    expect(screen.getByTestId('edit-agent')).toHaveAttribute('href', '/?ask=edit&agent=Meal%20reminder');
    expect(screen.queryByTestId('nobody')).toBeNull();
  });
});
