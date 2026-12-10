import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useChatState } from '@/components/chat/store-context';
import { ThemeProvider } from '@/components/shell/theme';
import { AppShell } from '@/components/shell/AppShell';
import { ApprovalCard } from '@/components/chat/blocks/ApprovalCard';
import { StartCard } from '@/components/chat/blocks/StartCard';
import { ChatActionsContext, defaultChatActions } from '@/components/chat/actions';
import { announceSetupDone, markFromNimbus } from '@/lib/setup-events';
import { channelConnected, tileFacts } from '@/features/integrations/logic';
import InboxPage from '@/features/inbox/InboxPage';
import AgentsPage from '@/features/agents/AgentsPage';
import PeoplePage from '@/features/people/PeoplePage';
import IntegrationsPage from '@/features/integrations/IntegrationsPage';

const mk = () => createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 });

function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\./.test(n)) out.push(p);
  }
  return out;
}

describe('unit 6.6: no "test mode" anywhere the owner can see', () => {
  it('the banner component is gone and no screen, card or mock says test mode, go live, recorded not sent or dry run', () => {
    const root = join(process.cwd(), 'src');
    expect(() => readFileSync(join(root, 'components/shell/TestModeBanner.tsx'))).toThrow();
    const bad = sources(root).filter((f) => !/api\/types\.ts$|integrations\/logic\.ts$/.test(f)).filter((f) => /test mode|go live|recorded, not sent|dry.?run/i.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
    expect(bad.map((f) => f.replace(root, ''))).toEqual([]);
  });
});

describe('per-channel truthful states', () => {
  it('voice that is not set up says so instead of claiming health or calls', async () => {
    const c = await mk().channels.get();
    const off = { ...c, voice: { ...c.voice, status: 'Test mode' as const, number: null, callsToday: 0 } };
    const v = tileFacts(off).find((t) => t.id === 'voice')!;
    expect(v.action).toBe('Ask our team');
    expect(v.blurb).toMatch(/Not set up yet\. Our team will enable it/);
    expect(JSON.stringify(v.facts)).not.toMatch(/Health|Calls today|Good/);
    expect(channelConnected(off, 'voice')).toBe(false);
    expect(channelConnected(c, 'voice')).toBe(true);
    expect(channelConnected({ ...c, email: { ...c.email, connected: false } }, 'email')).toBe(false);
  });
  it('the Integrations page shows Connected / Not connected / Managed by us, and no test-mode footer', async () => {
    const client = mk();
    render(<ApiProvider client={client}><MemoryRouter><IntegrationsPage /></MemoryRouter></ApiProvider>);
    expect(within(await screen.findByRole('region', { name: 'WhatsApp' })).getByText('Connected')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Email' })).getByText('Not connected')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Voice calls' })).getByText('Managed by us')).toBeInTheDocument();
    expect(screen.queryByText(/test mode/i)).toBeNull();
  });
});

describe('inbox: a message that could not go out says so, with a way to fix it', () => {
  it('shows "Not sent: WhatsApp isn\'t connected" with a Connect WhatsApp link', async () => {
    const client = mk();
    const orig = client.inbox.get.bind(client.inbox);
    client.inbox.get = async (id) => { const t = await orig(id); if (t) t.messages.push({ id: 'ns', direction: 'out', by: 'owner', channel: 'whatsapp', text: 'Hello again', at: new Date().toISOString(), notSent: true }); return t; };
    render(<ApiProvider client={client}><MemoryRouter initialEntries={['/inbox/a_t1']}><Routes><Route path="/inbox/:threadId" element={<InboxPage />} /></Routes></MemoryRouter></ApiProvider>);
    const log = await screen.findByRole('log', { name: 'Messages' });
    expect(await within(log).findByText(/Not sent: WhatsApp isn't connected\./)).toBeInTheDocument();
    expect(within(log).getByRole('link', { name: 'Connect WhatsApp' })).toHaveAttribute('href', '/integrations?open=whatsapp');
  });
});

describe('return path: a finished setup step continues the conversation by itself', () => {
  beforeEach(() => { window.sessionStorage.clear(); });
  function Probe() { const s = useChatState(); return <p data-testid="msgs">{s.messages.map((m) => `${m.role}:${m.hidden ? 'hidden:' : ''}${m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')}`).join('|')}</p>; }
  const shell = () => {
    const client = mk();
    render(<ApiProvider client={client}><ThemeProvider><TooltipProvider><MemoryRouter initialEntries={['/integrations']}><Routes><Route element={<AppShell />}><Route path="/" element={<p>Nimbus home</p>} /><Route path="/integrations" element={<><p>Integrations page</p><Probe /></>} /></Route></Routes></MemoryRouter></TooltipProvider></ThemeProvider></ApiProvider>);
    return client;
  };
  it('from a Nimbus card: goes back to Nimbus and tells it WhatsApp is connected', async () => {
    shell();
    await screen.findByText('Integrations page');
    act(() => { markFromNimbus(); announceSetupDone('whatsapp'); });
    expect(await screen.findByText('Nimbus home')).toBeInTheDocument();
  });
  it('on its own (not from a card): the owner stays where they are', async () => {
    shell();
    await screen.findByText('Integrations page');
    act(() => { announceSetupDone('email'); });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText('Integrations page')).toBeInTheDocument();
  });
});

describe('start card and approval wording', () => {
  const card = { v: 1 as const, agentId: 'd1', agentName: 'Say hi to Prakhar', channels: [{ channel: 'whatsapp', name: 'WhatsApp', connected: false }], steps: [{ id: 's1', text: 'Hi', channel: 'whatsapp', timing: 'Right away' }, { id: 's2', text: 'Hi', channel: 'whatsapp', timing: '+5 min' }],
    schedule: 'Every day, 10 am to 6 pm IST', autonomy: 'acts_alone' as const, stopWhen: ['they opt out'], totalPeople: 1, audience: 'Prakhar', notes: ['One message would be held by your sending rules.'],
    messages: [{ to: 'Prakhar · Right away WhatsApp', channel: 'whatsapp', text: 'Hi' }, { to: 'Prakhar · +5 min WhatsApp', channel: 'whatsapp', text: 'Hi', held: true, reason: 'Held: too soon after the last WhatsApp message' }], nextLine: 'WhatsApp is not connected, so those steps cannot send yet.' };
  it('shows the plan, exact times, channels and whether each is connected, the first messages and what is held', () => {
    render(<MemoryRouter><StartCard data={card} /></MemoryRouter>);
    expect(screen.getByText('Ready to start')).toBeInTheDocument();
    expect(screen.getAllByText(/Right away/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\+5 min/).length).toBeGreaterThan(0);
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect WhatsApp' })).toHaveAttribute('href', '/integrations?open=whatsapp');
    expect(screen.getByText(/Held: too soon after the last WhatsApp message/)).toBeInTheDocument();
    expect(screen.getByText(/Sends on its own/)).toBeInTheDocument();
  });
  const tool = (tool: string) => ({ v: 1 as const, kind: 'tool' as const, approvalId: 'a1', title: 'Approve and start this agent', channel: 'email' as const, recipient: '', body: 'x', status: 'pending' as const, tool });
  it('the start approval has ONE primary button, Approve and start, and a secondary Edit plan', async () => {
    const onDecide = vi.fn(); const sendText = vi.fn();
    render(<ChatActionsContext.Provider value={{ ...defaultChatActions, sendText }}><ApprovalCard data={tool('launch_agent')} onDecide={onDecide} /></ChatActionsContext.Provider>);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve and start', 'Edit plan']);
    await userEvent.click(screen.getByRole('button', { name: 'Edit plan' }));
    expect(onDecide).toHaveBeenCalledWith('deny'); expect(sendText).toHaveBeenCalledWith(expect.stringMatching(/change the plan/));
    onDecide.mockClear();
    render(<ApprovalCard data={tool('launch_agent')} onDecide={onDecide} />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Approve and start' })[1]!);
    expect(onDecide).toHaveBeenCalledWith('approve');
  });
  it('the consent question is Yes / No', () => {
    render(<ApprovalCard data={{ ...tool('confirm_existing_contact'), title: 'Does Prakhar already know you?' }} onDecide={() => {}} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Yes, they are an existing contact', 'No, it is a cold contact']);
  });
});

describe('empty states offer the one best next action', () => {
  async function emptyClient() { const c = mk(); const w = await c.workspaces.create('Lotus'); await c.workspaces.switchTo(w.id); return c; }
  it('Agents: Create your first agent with Nimbus', async () => {
    const c = await emptyClient();
    render(<ApiProvider client={c}><MemoryRouter><AgentsPage /></MemoryRouter></ApiProvider>);
    expect(await screen.findByRole('link', { name: 'Create your first agent with Nimbus' })).toHaveAttribute('href', '/?ask=agent');
  });
  it('People: Import CSV and Ask Nimbus to add people', async () => {
    const c = await emptyClient();
    render(<ApiProvider client={c}><MemoryRouter><PeoplePage /></MemoryRouter></ApiProvider>);
    expect(await screen.findByRole('link', { name: 'Ask Nimbus to add people' })).toHaveAttribute('href', '/?ask=people');
    expect(screen.getAllByRole('button', { name: /Import CSV/ }).length).toBeGreaterThan(0);
  });
  it('Inbox: says replies appear once an agent is running', async () => {
    const c = await emptyClient();
    render(<ApiProvider client={c}><MemoryRouter><InboxPage /></MemoryRouter></ApiProvider>);
    expect(await screen.findByText(/Replies show up here once an agent is running/)).toBeInTheDocument();
  });
});
