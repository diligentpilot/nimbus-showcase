import { describe, expect, it } from 'vitest';
import type { Contact } from '@/api/types';
import { BUILTIN_VIEWS, DEFAULT_COLUMNS, addView, filterRows, isEmptyFilter, isHot, removeView, scoreOf, toRows, toggleColumn } from './logic';

const mk = (id: string, status: Contact['status'], extra: Partial<Contact> = {}): Contact => ({ id, name: `Person ${id}`, company: 'Gupta Sweets', phone: '+91 9810000000', email: 'a@b.example', city: 'Noida', source: 'Website', addedAt: '2026-11-01T00:00:00Z', status, ...extra });

describe('people logic', () => {
  it('scores by status band and keeps opted-out people cold', () => {
    expect(scoreOf(mk('x', 'opted_out'))).toBeLessThan(20);
    expect(scoreOf(mk('x', 'meeting_booked'))).toBeGreaterThanOrEqual(90);
    expect(scoreOf(mk('abc', 'new'))).toBe(scoreOf(mk('abc', 'new')));
    expect(isHot(mk('x', 'opted_out'))).toBe(false);
    expect(isHot(mk('x', 'customer'))).toBe(true);
  });
  const rows = toRows([mk('1', 'contacted', { agentName: 'Lead Outreach', agentId: 'a1' }), mk('2', 'meeting_booked', { name: 'Anita Verma' }), mk('3', 'opted_out')], [{ contactId: '1', handler: 'owner', channel: 'email' }]);
  it('joins owner and channel from threads', () => {
    expect(rows[0]).toMatchObject({ owner: 'You', ownerIsYou: true, channel: 'email' });
    expect(rows[1]).toMatchObject({ owner: 'No agent yet', channel: 'whatsapp' });
  });
  it('filters by built-in views, owner, agent and search', () => {
    const f = (id: string) => filterRows(rows, BUILTIN_VIEWS.find((v) => v.id === id)!.filter).map((r) => r.contact.id);
    expect(f('all')).toEqual(['1', '2', '3']);
    expect(f('waiting')).toEqual(['1']);
    expect(f('booked')).toEqual(['2']);
    expect(f('optedout')).toEqual(['3']);
    expect(f('hot')).toEqual(['2']);
    expect(filterRows(rows, { owner: 'you' }).map((r) => r.contact.id)).toEqual(['1']);
    expect(filterRows(rows, { agentId: 'a1' })).toHaveLength(1);
    expect(filterRows(rows, { search: ' anita ' })).toHaveLength(1);
  });
  it('knows an empty filter', () => {
    expect(isEmptyFilter({})).toBe(true);
    expect(isEmptyFilter({ status: 'any', search: '  ' })).toBe(true);
    expect(isEmptyFilter({ hot: true })).toBe(false);
  });
  it('saves views with unique names and removes them', () => {
    const a = addView([], '  Gurgaon replies ', { status: 'replied', search: 'gurgaon' }, 'a');
    expect(a.view?.name).toBe('Gurgaon replies');
    const b = addView(a.list, 'gurgaon replies', {}, 'b');
    expect(b.view?.name).toBe('gurgaon replies 2');
    expect(addView(b.list, 'Hot', {}, 'c').view?.name).toBe('Hot 2');
    expect(addView(b.list, '   ', {}).view).toBeUndefined();
    expect(removeView(b.list, 'v_a').map((v) => v.id)).toEqual(['v_b']);
  });
  it('toggles columns in a stable order', () => {
    const off = toggleColumn(DEFAULT_COLUMNS, 'source');
    expect(off).not.toContain('source');
    expect(toggleColumn(off, 'source')).toEqual(DEFAULT_COLUMNS);
  });
});
