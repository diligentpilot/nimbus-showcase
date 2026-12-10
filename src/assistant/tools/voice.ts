import { z } from 'zod';
import { mkBlock } from '../blocks.js';
import { DEFAULT_WORKSPACE } from '../../tenancy/scope.js';
import { voiceLine, voiceStatusToday } from '../../voice/status.js';
import { listCalls } from '../../voice/calls.js';
import type { VoiceStatus } from '../../voice/profiles.js';
import { defineTool, type ToolContext, type ToolDef } from './registry.js';

// voice_status (unit 7.1): the truth about voice calls for this business, from the voice profiles our team set up. Read only. No ids, keys or provider names:
// profile names, masked numbers and counts. A plan with a call step and no profile says exactly that and offers "Ask our team".

export const VOICE_HREF = '/app/integrations?open=voice';

/** The workspace's voice status as Nimbus knows it. The platform's own default workspace runs voice from the server environment, so it reports the live adapter. */
export async function workspaceVoice(ctx: Pick<ToolContext, 'db' | 'workspaceId' | 'now' | 'services' | 'runtime'>): Promise<VoiceStatus> {
  if (ctx.workspaceId === DEFAULT_WORKSPACE) {
    const live = !(await ctx.runtime()).channels.dryRun.voice;
    return { state: live ? 'ready' : 'none', profiles: [], primary: null, problems: [], callsToday: 0, queuedToday: 0, failuresToday: 0, lastCallAt: null, lastFailure: null };
  }
  return voiceStatusToday(ctx.db, ctx.services.env ?? {}, ctx.workspaceId, ctx.now());
}

const voice_status = defineTool({
  name: 'voice_status', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'The truth about voice calls for this business: which voice agents (profiles) our team set up and their numbers, whether calls can go out, how many calls were queued today, and the last problem. Use it before saying a voice step will work, and when the owner asks which voice agent is used. If nothing is set up, say so plainly and offer to ask our team. A plan can name a profile with voiceProfile.',
  input: z.object({}),
  summarize: () => 'Check voice calls',
  summarizeResult: (d) => d.summary,
  async execute(_a, ctx) {
    const v = await workspaceVoice(ctx);
    const summary = voiceLine(v);
    ctx.emitBlock(mkBlock('notice', {
      level: v.state === 'ready' ? (v.failuresToday > 0 ? 'warning' : 'success') : 'info', title: 'Voice calls',
      text: `${summary}.${v.state === 'ready' ? ` ${v.callsToday} ${v.callsToday === 1 ? 'call' : 'calls'} today${v.failuresToday ? `, ${v.failuresToday} could not be placed or connected` : ''}.` : ' No calls are placed until it is set up.'}`.slice(0, 780),
      ...(v.state === 'ready' ? {} : { action: { label: 'Ask our team', href: VOICE_HREF } }),
    }));
    return {
      summary, state: v.state, ready: v.state === 'ready',
      profiles: v.profiles.map((p) => ({ name: p.name, number: p.numberMasked, default: p.isDefault, purpose: p.purpose, canCall: p.ready })),
      callsToday: v.callsToday, callsQueuedToday: v.queuedToday, failuresToday: v.failuresToday, lastCall: v.lastCallAt, lastProblem: v.lastFailure,
      note: v.state === 'ready'
        ? 'A plan uses the default voice agent unless it names one (voiceProfile). Calls are queued with the calling service and the result arrives later: never say a call connected until an outcome is reported.'
        : 'Voice is not working for this business yet, so a plan with a call step cannot place calls. Say that plainly and offer "Ask our team"; never claim a call will go out.',
    };
  },
});

const list_calls = defineTool({
  name: 'list_calls', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  untrusted: { personName: 'lead_field' },
  description: 'List recent voice calls with summary numbers (calls made, answered, answered share, average length, total connected minutes) and per-call outcome. Supports filtering by agentId, outcome (answered, no_answer, busy, failed, voicemail), date range (from/to ISO), or person/number search (q).',
  input: z.object({
    agentId: z.string().trim().min(1).max(80).optional(),
    outcome: z.enum(['answered', 'no_answer', 'busy', 'failed', 'voicemail', 'queued']).optional(),
    from: z.string().trim().max(40).optional(),
    to: z.string().trim().max(40).optional(),
    q: z.string().trim().max(80).optional(),
    limit: z.number().int().min(1).max(25).default(10),
  }),
  summarize: () => 'Read recent calls and outcomes',
  summarizeResult: (d) => `${d.summary.callsMade} calls (${d.summary.answered} answered)`,
  async execute(a, ctx) {
    const res = await listCalls(ctx.db, ctx.workspaceId, a);
    return { summary: res.summary, calls: res.items, hasMore: Boolean(res.nextCursor) };
  },
});

export const VOICE_TOOLS: ToolDef[] = [voice_status, list_calls];
