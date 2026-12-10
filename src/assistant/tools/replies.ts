// Setting up and trying the reply agent by talking to Nimbus (unit 11.2).
import { z } from 'zod';
import { getAgent } from '../../agents/store.js';
import { replySources, checkedDecision } from '../../replies/run.js';
import { DEFAULT_NEW_PEOPLE, getSetting, listSettings, saveSetting, type ReplyChannel, type SettingInput } from '../../replies/store.js';
import { scoped } from '../../tenancy/scope.js';
import type { Lead } from '../../types.js';
import { mkBlock } from '../blocks.js';
import { defineTool, notFound, ToolError, type ToolContext, type ToolDef } from './registry.js';
import { isSocial, SOCIAL_NAME } from '../../types.js';

const WHO = { everyone: 'Anyone who writes, including people not on your list', contacts: 'Only people on your list', campaigns: 'Only people you have already messaged' } as const;
const CHANNEL = { email: 'email', whatsapp: 'WhatsApp', instagram: 'Instagram', facebook: 'Facebook' } as const;
const HOW = { acts_alone: 'It sends replies on its own and asks you only when it does not know.', asks_first: 'It asks you before sending each reply.' } as const;

const change = z.object({
  agentId: z.string().min(1).max(100).optional().describe('Leave out for the responder that answers for the whole business; it is created if there is none.'),
  enabled: z.boolean(),
  audience: z.enum(['everyone', 'contacts', 'campaigns']).optional().describe('Leave out unless the owner asked to limit who is answered.'),
  newPeoplePerDay: z.number().int().min(0).max(100000).optional().describe('New people answered per day; 0 means no limit.'),
  instructions: z.string().max(4000).optional(),
  channels: z.array(z.enum(['email', 'whatsapp', 'instagram', 'facebook'])).min(1).max(4).optional().describe('instagram and facebook each cover direct messages and comments.'),
  autonomy: z.enum(['acts_alone', 'asks_first']).optional().describe('Leave out unless the owner asked to approve each reply.'),
  bookingLink: z.union([z.string().url().max(500), z.literal('')]).optional(),
});
type Change = z.infer<typeof change>;

const db = (ctx: ToolContext) => scoped(ctx.db, ctx.workspaceId);

async function agentName(ctx: ToolContext, agentId: string | null): Promise<string> {
  if (!agentId) return (await getSetting(db(ctx), null))?.agentName ?? 'A new responder';
  const a = await getAgent(db(ctx), agentId);
  if (!a) throw notFound('That agent');
  return a.name;
}

/** The setting as it would be after the change: what was not mentioned stays, a new responder answers everyone and sends on its own. */
async function merged(ctx: ToolContext, a: Change): Promise<SettingInput> {
  const agent = a.agentId ? await getAgent(db(ctx), a.agentId) : null;
  if (a.agentId && !agent) throw notFound('That agent');
  const found = await getSetting(db(ctx), a.agentId ?? null);
  const old: SettingInput = found ?? {
    agentId: a.agentId ?? null, enabled: false, audience: 'everyone', newPeoplePerDay: DEFAULT_NEW_PEOPLE, autonomy: agent?.autonomy ?? 'acts_alone', instructions: '',
    channels: agent ? agent.channels.filter((c): c is ReplyChannel => c !== 'call') : ['email', 'whatsapp'], bookingLink: null,
  };
  const channels = [...new Set(a.channels ?? old.channels)];
  return {
    agentId: found?.agentId ?? a.agentId ?? null, enabled: a.enabled, audience: a.audience ?? old.audience, newPeoplePerDay: a.newPeoplePerDay ?? old.newPeoplePerDay,
    autonomy: a.autonomy ?? old.autonomy, instructions: a.instructions ?? old.instructions,
    channels: channels.length ? channels : ['email', 'whatsapp'], bookingLink: a.bookingLink === undefined ? old.bookingLink : a.bookingLink || null,
  };
}

/** Which responder new people would reach on a channel, when this change moves them. */
async function frontNotes(ctx: ToolContext, next: SettingInput): Promise<string[]> {
  const agent = next.agentId ? await getAgent(db(ctx), next.agentId) : null;
  if ((agent && agent.template !== 'responder') || !next.enabled || next.audience !== 'everyone') return [];
  const open = (await listSettings(db(ctx))).filter((s) => s.responder && s.enabled && s.audience === 'everyone');
  const notes: string[] = [];
  for (const ch of next.channels) {
    const was = open.find((s) => s.channels.includes(ch));
    if (!was || was.agentId === next.agentId) continue;
    // starting a responder makes it the newest; one already running keeps its place
    const takesOver = !agent || agent.status !== 'running';
    notes.push(takesOver ? `New people who write on ${CHANNEL[ch]} will be answered by this responder instead of ${was.agentName}.` : `New people who write on ${CHANNEL[ch]} are still answered by ${was.agentName}.`);
  }
  return notes;
}

async function linkedPhone(ctx: ToolContext): Promise<boolean> {
  if (ctx.services.whatsappPairing?.(ctx.workspaceId) === 'connected') return true;
  return ctx.workspaceId === 'default' && (await ctx.runtime()).env.WHATSAPP_MODE?.toLowerCase() === 'baileys';
}

/** Says which chosen social channel has no account behind it, so nothing would arrive. */
async function socialNotes(ctx: ToolContext, channels: readonly string[]): Promise<string[]> {
  const wanted = channels.filter(isSocial);
  if (!wanted.length) return [];
  const social = ctx.services.social;
  let have: string[] = [];
  if (social && (await social.saved(ctx.workspaceId))) {
    try { have = (await social.accounts(ctx.workspaceId)).map((a) => a.platform); } catch { return []; } // cannot tell right now: say nothing rather than something wrong
  }
  return wanted.filter((c) => !have.includes(c)).map((c) => `${SOCIAL_NAME[c]} is not connected yet, so nothing arrives from it until you connect it on the Integrations page.`);
}

async function explain(ctx: ToolContext, a: Change): Promise<string> {
  const s = await merged(ctx, a);
  const name = s.agentId ? await agentName(ctx, s.agentId) : 'A new responder';
  if (!s.enabled) return `${name} will stop replying automatically.`;
  const lines = [
    `${name} replies on ${s.channels.map((c) => CHANNEL[c]).join(' and ')}.`,
    `Who is answered: ${WHO[s.audience]}.`,
    HOW[s.autonomy],
    ...(s.audience === 'everyone' ? [`New people are added to your list${s.newPeoplePerDay ? `, up to ${s.newPeoplePerDay} a day` : ''}.`] : []),
    ...(s.audience === 'everyone' && s.channels.includes('whatsapp') && (await linkedPhone(ctx)) ? ["Everyone who messages this number, including friends and family, will get a reply. Say 'only people I have messaged' to limit it."] : []),
    ...(await frontNotes(ctx, s)),
    ...((await ctx.engine()).replyModel ? [] : ['No AI model is connected, so messages will come to you instead.']),
    ...(await socialNotes(ctx, s.channels)),
  ];
  return lines.join(' ').slice(0, 800);
}

const get_reply_settings = defineTool({
  name: 'get_reply_settings', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Who is answered automatically when people write in: every responder and every agent that answers replies, with its name.',
  input: z.object({}),
  summarizeResult: (d) => `${d.settings.length} reply ${d.settings.length === 1 ? 'setting' : 'settings'}`,
  async execute(_a, ctx) {
    const out = [];
    for (const s of await listSettings(db(ctx))) out.push({ ...s, name: s.agentName, answers: WHO[s.audience] });
    return { settings: out };
  },
});

const set_replies = defineTool({
  name: 'set_replies', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Switch automatic replies on or off, for the responder (an agent on the Agents page) or another agent. A new setting answers anyone who writes and sends on its own. Leave audience and autonomy out unless the owner asks to limit who is answered ("only my contacts", "only the people in this campaign") or to approve each reply. Also use this for "have a conversation and close them": if they have not said what closed means, ask. For a new plan that should hold the conversation afterwards (calls then chat), pass replies to propose_agent instead. The owner approves on a card.',
  input: change,
  summarize: (a) => (a.enabled ? 'Switch on automatic replies as described on the card?' : 'Switch automatic replies off?'),
  summarizeResult: (d) => (d.setting.enabled ? 'Automatic replies are on' : 'Automatic replies are off'),
  async describe(a, ctx) {
    ctx.emitBlock(mkBlock('notice', { level: 'info', title: a.enabled ? 'Automatic replies' : 'Automatic replies off', text: await explain(ctx, a) }));
  },
  async execute(a, ctx) {
    const what = await explain(ctx, a);
    const setting = await saveSetting(db(ctx), await merged(ctx, a), ctx.now());
    return { setting, what, note: 'Only messages received from now on are answered.' };
  },
});

const try_reply = defineTool({
  name: 'try_reply', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'member',
  description: 'Show how the reply agent would answer a pretend message from a new person. Nothing is saved or sent.',
  input: z.object({ agentId: z.string().min(1).max(100).optional(), message: z.string().min(1).max(2000), channel: z.enum(['whatsapp', 'email']).optional() }),
  timeoutMs: 90_000,
  async execute(a, ctx) {
    await agentName(ctx, a.agentId ?? null);
    const engine = await ctx.engine();
    if (!engine.replyModel) throw new ToolError('unavailable', 'No AI model is connected, so a reply cannot be tried.');
    const setting = (await getSetting(db(ctx), a.agentId ?? null)) ?? { instructions: '', bookingLink: null };
    const now = ctx.now().toISOString();
    const channel = a.channel ?? 'whatsapp';
    const lead: Lead = { id: 'try', name: 'A new person', company: null, email: null, phone: null, status: 'ACTIVE', attrs: {}, consent: 'inbound', createdAt: now };
    const pretend = { id: 0, leadId: 'try', ts: now, kind: 'message_received' as const, channel, direction: 'in' as const, payload: { text: a.message } };
    const { d, claims } = await checkedDecision(engine, lead, await replySources(engine, setting), { lead, timeline: [pretend], now, stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: [channel], playbook: '' });
    return { decision: d, unverified: claims, note: claims.length ? 'This would not be sent as written: it states something found nowhere in your information.' : 'Nothing was sent.' };
  },
});

export const REPLY_TOOLS: ToolDef[] = [get_reply_settings, set_replies, try_reply];
