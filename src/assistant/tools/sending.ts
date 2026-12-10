import { z } from 'zod';
import { readSending, setHonorOptOuts, setSendingMode } from '../../sending.js';
import { defineTool, refused, type ToolDef } from './registry.js';

// Two decisions that belong to the owner alone (owner or admin): the sending safeguards on or off, and whether a person's own opt-out is
// honoured. Each is a PARKED action: Nimbus can only propose it; the setting changes when the owner presses the button on the decision card.
// A plain chat "yes" never applies them (see wire/route.ts), so text the model read or wrote can never turn a safeguard off by itself.

export const BUTTON_ONLY_TOOLS = ['set_sending_mode', 'set_honor_opt_outs'] as const;

const set_sending_mode = defineTool({
  name: 'set_sending_mode', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'admin',
  description: 'Propose switching the sending safeguards. "free" (the default): nothing is blocked, you only show warnings and the owner is responsible. "guarded": protective limits apply (contact hours, daily limits, do-not-disturb, cold WhatsApp, number ramp). Only call this when the owner asked to change it. The owner decides on a card with a button; nothing changes until they press it.',
  input: z.object({ mode: z.enum(['free', 'guarded']) }),
  summarize: (a) => (a.mode === 'guarded'
    ? 'Turn sending safeguards ON? Contact hours, daily limits, do-not-disturb numbers and cold WhatsApp contacts will be held back again.'
    : 'Turn sending safeguards OFF? I will show warnings but I will not block you, and you take responsibility for who you message and when.'),
  summarizeResult: (d) => (d.mode === 'guarded' ? 'Sending safeguards are on' : 'Sending safeguards are off: you take responsibility'),
  async execute(a, ctx) {
    if (ctx.workspaceId === 'default') throw refused('This business always uses the safeguards.');
    await setSendingMode(ctx.db, ctx.workspaceId, a.mode);
    const rt = await ctx.runtime(); rt.engine.invalidateSending();
    return { mode: a.mode, changed: true };
  },
});

const set_honor_opt_outs = defineTool({
  name: 'set_honor_opt_outs', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'admin',
  description: 'Propose turning off (or back on) leaving out people who asked to stop (STOP, unsubscribe, do not contact). It is ON by default. Only call it when the owner clearly asked to message people who opted out, or to turn the protection back on. The owner decides on a card with a button; nothing changes until they press it.',
  input: z.object({ honor: z.boolean() }),
  summarize: (a) => (a.honor
    ? 'Leave out people who asked to stop again?'
    : 'Message people even if they replied STOP? People who replied STOP will be messaged again. WhatsApp and email providers may restrict or ban your number or domain, and you are responsible.'),
  summarizeResult: (d) => (d.honor ? 'People who asked to stop are left out' : 'People who asked to stop will be messaged (you are responsible)'),
  async execute(a, ctx) {
    if (ctx.workspaceId === 'default') throw refused('This business always leaves out people who asked to stop.');
    if ((await readSending(ctx.db, ctx.workspaceId)).mode === 'guarded' && !a.honor) throw refused('The sending safeguards are on, and they always leave out people who asked to stop. Turn the safeguards off first if the owner wants that.');
    await setHonorOptOuts(ctx.db, ctx.workspaceId, a.honor);
    const rt = await ctx.runtime(); rt.engine.invalidateSending();
    return { honor: a.honor, changed: true };
  },
});

export const SENDING_TOOLS: ToolDef[] = [set_sending_mode, set_honor_opt_outs];
