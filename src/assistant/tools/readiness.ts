import { z } from 'zod';
import { mkBlock } from '../blocks.js';
import { scoped } from '../../tenancy/scope.js';
import { defineTool, type ToolDef } from './registry.js';
import { VOICE_HREF, workspaceVoice } from './voice.js';
import { voiceLine } from '../../voice/status.js';

// One read tool for "is my agent ready?" and "help me configure WhatsApp / email": it answers in a single step, draws ONE card and carries
// the single most useful next action as a button (a same-app link, validated by the block schema).

const WA = '/app/integrations?open=whatsapp', EM = '/app/integrations?open=email';
type State = 'connected' | 'waiting' | 'not_connected';

const check_readiness = defineTool({
  name: 'check_readiness', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Is the workspace ready to start outreach? Shows a checklist card (people, WhatsApp, email, voice, an agent) with the next step as a button. Pass focus whatsapp or email when the owner wants help connecting that channel: shows the options with a button that opens its setup.',
  input: z.object({ focus: z.enum(['whatsapp', 'email']).optional() }),
  summarize: () => 'Check what is ready', summarizeResult: (d) => d.verdict,
  async execute(a, ctx) {
    const rt = await ctx.runtime();
    const dry = rt.channels.dryRun;
    const pairing = ctx.services.whatsappPairing?.(ctx.workspaceId);
    const wa: State = pairing === 'waiting' ? 'waiting' : pairing === 'connected' || !dry.whatsapp ? 'connected' : 'not_connected';
    const em: State = dry.email ? 'not_connected' : 'connected';
    const vs = await workspaceVoice(ctx);
    const people = (await ctx.repo.snapshotCounts()).total;
    const agents = await scoped(ctx.db, ctx.workspaceId).query<{ status: string }>(`SELECT status FROM agents WHERE workspace_id=$WS ORDER BY created_at LIMIT 5`);
    const agent = agents.find((x) => x.status === 'running') ?? agents[0];

    if (a.focus) {
      const state = a.focus === 'whatsapp' ? wa : em;
      const name = a.focus === 'whatsapp' ? 'WhatsApp' : 'Email';
      const text = state === 'connected' ? `${name} is already connected.` : a.focus === 'whatsapp'
        ? 'You can link a phone by scanning a code (quickest, good for a small team) or connect the WhatsApp Business API (for higher volume). Both take a few minutes.'
        : 'Add the address you send from and the sending key from your email provider. You can send yourself a test email before anything goes out.';
      ctx.emitBlock(mkBlock('notice', { level: state === 'connected' ? 'success' : 'info', title: state === 'connected' ? `${name} is connected` : `Connect ${name}`, text, ...(state === 'connected' ? {} : { action: { label: `Open ${name} setup`, href: a.focus === 'whatsapp' ? WA : EM } }) }));
      return { focus: a.focus, state, note: state === 'connected' ? undefined : `${name} is not connected, so nothing can be sent on it yet.` };
    }

    const items = [
      { id: 'people', label: 'People imported', done: people > 0, detail: people > 0 ? `${people} ${people === 1 ? 'person' : 'people'}` : 'No people yet' },
      { id: 'whatsapp', label: 'WhatsApp', done: wa === 'connected', detail: wa === 'connected' ? 'Connected' : wa === 'waiting' ? 'Waiting for the phone to be linked' : 'Not connected', ...(wa === 'connected' ? {} : { action: { label: 'Connect WhatsApp', href: WA } }) },
      { id: 'email', label: 'Email', done: em === 'connected', detail: em === 'connected' ? 'Connected' : 'Not connected', ...(em === 'connected' ? {} : { action: { label: 'Connect email', href: EM } }) },
      { id: 'voice', label: 'Voice calls (managed by the team)', done: vs.state === 'ready', detail: voiceLine(vs), ...(vs.state === 'ready' ? {} : { action: { label: 'Ask our team', href: VOICE_HREF } }) },
      { id: 'agent', label: 'An agent', done: !!agent && agent.status === 'running', detail: !agent ? 'No agent yet' : agent.status === 'running' ? 'Running' : `Saved, ${agent.status === 'paused' ? 'paused' : 'not started yet'}` },
    ];
    const missing = items.filter((i) => !i.done);
    const next = !people ? { label: 'Add my people', prompt: 'Help me add my people' }
      : wa !== 'connected' ? { label: 'Connect WhatsApp', href: WA }
      : em !== 'connected' ? { label: 'Connect email', href: EM }
      : !agent ? { label: 'Create my first agent', prompt: 'Create my first outreach agent' }
      : agent.status !== 'running' ? { label: 'Start my agent', prompt: 'Start my agent' } : undefined;
    const verdict = missing.length === 0 ? 'Yes, everything is ready and your agent is running.' : `Not quite: ${missing.length === 1 ? 'one thing is' : `${missing.length} things are`} left.`;
    ctx.emitBlock(mkBlock('setup_checklist', { title: 'Ready to start?', items, progress: { done: items.length - missing.length, total: items.length }, ...(next ? { action: next } : {}) }));
    return { verdict, ready: missing.length === 0, channels: { whatsapp: wa, email: em, voice: vs.state === 'ready' ? 'live' : vs.state === 'incomplete' ? 'being_set_up' : 'not_set_up' }, voice: voiceLine(vs), people, agent: agent?.status ?? null, notDone: missing.map((m) => m.label), next: next?.label ?? null,
      note: wa !== 'connected' || em !== 'connected' ? 'Say which channel is not connected; never claim anything was sent.' : undefined };
  },
});

export const READINESS_TOOLS: ToolDef[] = [check_readiness];
