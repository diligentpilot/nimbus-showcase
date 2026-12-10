import { describe, expect, it } from 'vitest';
import type { InboxThread } from '@/api/types';
import { canSend, countFor, draftFor, filterThreads, ownerLabel, paneFor } from './logic';

const t = (id: string, extra: Partial<InboxThread> = {}): InboxThread => ({ id, contactId: `c${id}`, contactName: `Rajesh Gupta ${id}`, company: 'Gupta Sweets', channel: 'whatsapp', lastMessageAt: '2026-11-26T10:00:00Z', preview: 'Hello', handler: 'ai', needsOwner: false, unread: 0, agentName: 'Lead Outreach', messages: [], ...extra });
const list = [t('1', { needsOwner: true, handler: 'owner', unread: 2 }), t('2', { channel: 'email', preview: 'Quote please' }), t('3', { unread: 1, channel: 'call' })];

describe('inbox logic', () => {
  it('filters and counts', () => {
    expect(filterThreads(list, 'needs_you', '').map((x) => x.id)).toEqual(['1']);
    expect(filterThreads(list, 'unread', '').map((x) => x.id)).toEqual(['1', '3']);
    expect(filterThreads(list, 'mine', '').map((x) => x.id)).toEqual(['1']);
    expect(filterThreads(list, 'all', '', 'email').map((x) => x.id)).toEqual(['2']);
    expect(filterThreads(list, 'all', ' quote ').map((x) => x.id)).toEqual(['2']);
    expect(countFor(list, 'unread')).toBe(2);
  });
  it('names the owner and gates sending on take over', () => {
    expect(ownerLabel(list[0]!)).toBe('You');
    expect(ownerLabel(list[1]!)).toBe('Lead Outreach');
    expect(canSend(list[1]!, 'hi')).toBe(false);
    expect(canSend(list[0]!, '   ')).toBe(false);
    expect(canSend(list[0]!, 'hi')).toBe(true);
  });
  it('drafts a reply from the last customer message', () => {
    const msg = (text: string) => ({ id: 'm', direction: 'in' as const, by: 'contact' as const, channel: 'whatsapp' as const, text, at: '' });
    expect(draftFor({ contactName: 'Anita Verma', messages: [msg('Please send the price')] })).toMatch(/^Hi Anita.*quote/);
    expect(draftFor({ contactName: 'Anita Verma', messages: [msg('Can someone visit Saturday?')] })).toMatch(/slot/);
    expect(draftFor({ contactName: 'Anita Verma', messages: [] })).toMatch(/^Hi Anita/);
  });
  it('picks one pane for a phone', () => {
    expect(paneFor(undefined, false)).toBe('list');
    expect(paneFor('t1', false)).toBe('thread');
    expect(paneFor('t1', true)).toBe('info');
  });
});
