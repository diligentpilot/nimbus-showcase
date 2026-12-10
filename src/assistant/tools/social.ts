// Comment-to-direct-message on Instagram and Facebook (unit 18), run by the connected social service, which a business never sees. Setting it up means messages go out on their own, so it is
// approved on a card.
import { z } from 'zod';
import { mkBlock } from '../blocks.js';
import { scoped } from '../../tenancy/scope.js';
import { listAutomations } from '../../social/store.js';
import { NOT_CONNECTED, SocialError, type SocialService } from '../../social/service.js';
import { defineTool, notFound, ToolError, type ToolContext, type ToolDef } from './registry.js';

function social(ctx: ToolContext): SocialService {
  if (!ctx.services.social) throw new ToolError('unavailable', NOT_CONNECTED);
  return ctx.services.social;
}
async function told<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (e) { if (e instanceof SocialError) throw new ToolError(e.status === 404 ? 'not_found' : 'unavailable', e.message); throw e; }
}
async function mine(ctx: ToolContext, id: string) {
  const a = (await listAutomations(scoped(ctx.db, ctx.workspaceId))).find((x) => x.id === id);
  if (!a) throw notFound('That automation');
  return a;
}

const list_comment_to_dm = defineTool({
  name: 'list_comment_to_dm', pack: 'gtm', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Whether Instagram and Facebook are connected, the connected accounts, and the comment-to-direct-message automations set up here.',
  input: z.object({}),
  async execute(_a, ctx) {
    const s = social(ctx);
    const connected = !!(await s.saved(ctx.workspaceId));
    return {
      connected, ...(connected ? { accounts: await told(() => s.accounts(ctx.workspaceId)) } : { how: NOT_CONNECTED }),
      automations: (await s.automations(ctx.workspaceId)).map(({ zernioId: _z, ...a }) => a),
    };
  },
});

const setInput = z.object({
  accountId: z.string().min(1).max(100).optional().describe('From list_comment_to_dm. Leave out when only one Instagram or Facebook account is connected.'),
  name: z.string().trim().min(1).max(80),
  keywords: z.array(z.string().trim().min(1).max(60)).max(20).describe('Words in a comment that trigger it. Empty means every comment.'),
  matchMode: z.enum(['word', 'contains', 'exact']).optional(),
  message: z.string().trim().min(1).max(1000).describe('The direct message sent to the person who commented.'),
  publicReply: z.string().trim().max(300).optional().describe('A short public answer under their comment.'),
  postId: z.string().trim().min(1).max(100).optional().describe('The platform id of one post. Leave out for every post.'),
});

const set_comment_to_dm = defineTool({
  name: 'set_comment_to_dm', pack: 'gtm', risk: 'outbound', needsApproval: true, minRole: 'member',
  description: 'Send a direct message automatically to anyone who comments certain words on an Instagram or Facebook post ("comment PRICE and we message you"). To answer direct messages and comments with the reply agent instead, use set_replies with the instagram or facebook channel. The owner approves on a card.',
  input: setInput,
  summarize: () => 'Start sending this message to people who comment, as described on the card?',
  summarizeResult: () => 'The comment-to-message automation is running',
  async describe(a, ctx) {
    const account = await told(() => social(ctx).dmAccount(ctx.workspaceId, a.accountId));
    const when = a.keywords.length ? `comments ${a.keywords.map((k) => `"${k}"`).join(' or ')}` : 'comments anything at all';
    ctx.emitBlock(mkBlock('notice', {
      level: a.keywords.length ? 'info' : 'warning', title: `Comment to message: ${a.name}`,
      text: `When someone ${when} on ${a.postId ? 'that post' : 'any post'} of @${account.username} (${account.platform}), they are sent: "${a.message}"${a.publicReply ? ` and this appears under their comment: "${a.publicReply}"` : ''}. It is sent automatically, without asking you each time, and the reply agent leaves those comments to it.`,
    }));
  },
  async execute(a, ctx) {
    const id = await told(() => social(ctx).createAutomation(ctx.workspaceId, {
      accountId: a.accountId ?? '', name: a.name, keywords: a.keywords, matchMode: a.matchMode ?? 'word', message: a.message, publicReply: a.publicReply || null, platformPostId: a.postId ?? null,
    }, ctx.now()));
    return { id, note: 'Running.' };
  },
});

const stop_comment_to_dm = defineTool({
  name: 'stop_comment_to_dm', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member',
  description: 'Stop one comment-to-direct-message automation. Take the id from list_comment_to_dm. The owner approves on a card.',
  input: z.object({ id: z.string().min(1).max(100) }),
  summarize: () => 'Stop this comment-to-message automation?',
  summarizeResult: () => 'Stopped',
  async describe(a, ctx) {
    const x = await mine(ctx, a.id);
    ctx.emitBlock(mkBlock('notice', { level: 'info', title: `Stop: ${x.name}`, text: 'People who comment will no longer be messaged automatically.' }));
  },
  async execute(a, ctx) {
    await mine(ctx, a.id);
    const x = await told(() => social(ctx).stopAutomation(ctx.workspaceId, a.id));
    return { stopped: x.name };
  },
});

export const SOCIAL_TOOLS: ToolDef[] = [list_comment_to_dm, set_comment_to_dm, stop_comment_to_dm];
