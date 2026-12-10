import type { ChannelKind, InboxThread } from '@/api/types';

export type InboxFilter = 'all' | 'needs_you' | 'unread' | 'mine';
export const FILTERS: { id: InboxFilter; label: string }[] = [{ id: 'all', label: 'All' }, { id: 'needs_you', label: 'Needs you' }, { id: 'unread', label: 'Unread' }, { id: 'mine', label: 'Handled by you' }];
export const CHANNEL_LABEL: Record<ChannelKind, string> = { whatsapp: 'WhatsApp', email: 'Email', call: 'Voice', instagram: 'Instagram', facebook: 'Facebook' };

export function matchesFilter(t: InboxThread, f: InboxFilter): boolean {
  if (f === 'needs_you') return t.needsOwner;
  if (f === 'unread') return t.unread > 0;
  if (f === 'mine') return t.handler === 'owner';
  return true;
}
export function filterThreads(list: InboxThread[], f: InboxFilter, query: string, channel: ChannelKind | 'all' = 'all'): InboxThread[] {
  const q = query.trim().toLowerCase();
  return list.filter((t) => matchesFilter(t, f) && (channel === 'all' || t.channel === channel) && (!q || `${t.contactName} ${t.company} ${t.preview}`.toLowerCase().includes(q)));
}
export const countFor = (list: InboxThread[], f: InboxFilter) => list.filter((t) => matchesFilter(t, f)).length;

/** Who is answering this conversation right now. */
export const ownerLabel = (t: Pick<InboxThread, 'handler' | 'agentName'>) => (t.handler === 'owner' ? 'You' : t.agentName ?? 'The agent');

/** Reply text may be sent only while the owner has taken over and the text is not blank. */
export const canSend = (t: Pick<InboxThread, 'handler'>, text: string) => t.handler === 'owner' && text.trim().length > 0;

/** A plain starter reply the owner can edit (mock for "Ask Nimbus for a draft"). */
export function draftFor(t: Pick<InboxThread, 'contactName' | 'messages'>): string {
  const first = t.contactName.split(' ')[0];
  const last = [...t.messages].reverse().find((m) => m.by === 'contact')?.text.toLowerCase() ?? '';
  if (/quote|price|cost|plan/.test(last)) return `Hi ${first}, thank you for asking. I will send the quote with installation included shortly. Is there a date you need it by?`;
  if (/saturday|visit|technician|tomorrow|time/.test(last)) return `Hi ${first}, yes, that works. I will confirm the slot and share the details here.`;
  return `Hi ${first}, thank you for getting back to me. How can I help you further?`;
}

/** Which single pane a phone shows. */
export type Pane = 'list' | 'thread' | 'info';
export const paneFor = (threadId: string | undefined, info: boolean): Pane => (!threadId ? 'list' : info ? 'info' : 'thread');

/** An Instagram or Facebook conversation can be a direct message or a public comment, and a reply goes back the same way. */
export const replyNote = (t: { channel: string }) => (t.channel === 'instagram' || t.channel === 'facebook' ? 'Your reply goes back the way they wrote. If their last message was a comment, it is posted publicly under it.' : null);
