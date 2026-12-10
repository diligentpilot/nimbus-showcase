import type { ChannelKind, Contact, ContactStatus } from '@/api/types';
import { readJSON, writeJSON } from '@/lib/storage';

/** Pure logic for People: scoring, filters, saved views, columns. */
export const STATUS_LABEL: Record<ContactStatus, string> = { new: 'New', contacted: 'Waiting on reply', replied: 'Replied', meeting_booked: 'Booked', opted_out: 'Opted out', customer: 'Customer' };
export type StatusTone = '' | 'ok' | 'warn' | 'bad' | 'info';
export const STATUS_TONE: Record<ContactStatus, StatusTone> = { new: 'info', contacted: 'warn', replied: 'ok', meeting_booked: 'ok', opted_out: '', customer: 'ok' };
export const CHANNEL_NAME: Record<ChannelKind, string> = { whatsapp: 'WhatsApp', email: 'Email', call: 'Voice', instagram: 'Instagram', facebook: 'Facebook' };

/** A 0-100 interest score. Deterministic: status sets the band and the id nudges it so rows differ. */
export function scoreOf(c: Pick<Contact, 'id' | 'status'>): number {
  const base: Record<ContactStatus, number> = { new: 38, contacted: 52, replied: 76, meeting_booked: 90, customer: 94, opted_out: 8 };
  let h = 0;
  for (const ch of c.id) h = (h * 31 + ch.charCodeAt(0)) % 17;
  return Math.min(99, base[c.status] + (c.status === 'opted_out' ? h % 5 : h));
}
export const isHot = (c: Pick<Contact, 'id' | 'status'>) => c.status !== 'opted_out' && scoreOf(c) >= 80;

export interface ViewFilter { status?: ContactStatus | 'any'; hot?: boolean; owner?: 'any' | 'you' | 'agent'; agentId?: string; search?: string }
export interface SavedView { id: string; name: string; filter: ViewFilter; builtin?: boolean }
export const BUILTIN_VIEWS: SavedView[] = [
  { id: 'all', name: 'All', filter: {}, builtin: true },
  { id: 'hot', name: 'Hot', filter: { hot: true }, builtin: true },
  { id: 'waiting', name: 'Waiting on reply', filter: { status: 'contacted' }, builtin: true },
  { id: 'booked', name: 'Booked', filter: { status: 'meeting_booked' }, builtin: true },
  { id: 'optedout', name: 'Opted out', filter: { status: 'opted_out' }, builtin: true },
];

export interface PersonRow { contact: Contact; score: number; owner: string; ownerIsYou: boolean; channel: ChannelKind }
export interface ThreadInfo { contactId: string; handler: 'ai' | 'owner'; channel: ChannelKind }

/** Join contacts with their conversation (owner and channel) into table rows. */
export function toRows(contacts: Contact[], threads: ThreadInfo[]): PersonRow[] {
  const byContact = new Map(threads.map((t) => [t.contactId, t]));
  return contacts.map((contact) => {
    const t = byContact.get(contact.id);
    const ownerIsYou = t?.handler === 'owner';
    return { contact, score: scoreOf(contact), owner: ownerIsYou ? 'You' : contact.agentName ?? 'No agent yet', ownerIsYou, channel: t?.channel ?? 'whatsapp' };
  });
}

export function filterRows(rows: PersonRow[], f: ViewFilter): PersonRow[] {
  const s = f.search?.trim().toLowerCase();
  return rows.filter((r) => {
    const c = r.contact;
    if (f.status && f.status !== 'any' && c.status !== f.status) return false;
    if (f.hot && !isHot(c)) return false;
    if (f.owner === 'you' && !r.ownerIsYou) return false;
    if (f.owner === 'agent' && r.ownerIsYou) return false;
    if (f.agentId && c.agentId !== f.agentId) return false;
    if (s && !`${c.name} ${c.company} ${c.city} ${c.phone} ${c.email}`.toLowerCase().includes(s)) return false;
    return true;
  });
}
export const isEmptyFilter = (f: ViewFilter) => !f.hot && !f.search?.trim() && !f.agentId && (!f.status || f.status === 'any') && (!f.owner || f.owner === 'any');

export const COLUMNS = [
  { id: 'company', label: 'Company' }, { id: 'status', label: 'Status' }, { id: 'owner', label: 'Owner' }, { id: 'channel', label: 'Channel' },
  { id: 'lastTouch', label: 'Last touch' }, { id: 'source', label: 'Source' }, { id: 'score', label: 'Score' },
] as const;
export type ColumnId = (typeof COLUMNS)[number]['id'];
export const DEFAULT_COLUMNS: ColumnId[] = COLUMNS.map((c) => c.id);

const VIEWS_KEY = 'gtm.people.views.v1';
const COLS_KEY = 'gtm.people.columns.v1';
export function loadSavedViews(): SavedView[] {
  const v = readJSON<SavedView[]>(VIEWS_KEY, []);
  return Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string' && x.filter && typeof x.filter === 'object') : [];
}
export function storeSavedViews(v: SavedView[]) { writeJSON(VIEWS_KEY, v); }
/** Add a view with a unique, trimmed name; returns the new list and the created view (or undefined when the name is empty). */
export function addView(list: SavedView[], name: string, filter: ViewFilter, nowId: string = Date.now().toString(36)): { list: SavedView[]; view?: SavedView } {
  const n = name.trim();
  if (!n) return { list };
  const taken = new Set([...BUILTIN_VIEWS, ...list].map((v) => v.name.toLowerCase()));
  let unique = n; let i = 2;
  while (taken.has(unique.toLowerCase())) unique = `${n} ${i++}`;
  const view: SavedView = { id: `v_${nowId}`, name: unique, filter: { ...filter, search: filter.search?.trim() || undefined } };
  return { list: [...list, view], view };
}
export const removeView = (list: SavedView[], id: string) => list.filter((v) => v.id !== id);
export function loadColumns(): ColumnId[] {
  const v = readJSON<string[]>(COLS_KEY, DEFAULT_COLUMNS);
  const ok = Array.isArray(v) ? DEFAULT_COLUMNS.filter((c) => v.includes(c)) : DEFAULT_COLUMNS;
  return ok;
}
export function storeColumns(c: ColumnId[]) { writeJSON(COLS_KEY, c); }
export function toggleColumn(cols: ColumnId[], id: ColumnId): ColumnId[] {
  return DEFAULT_COLUMNS.filter((c) => (c === id ? !cols.includes(c) : cols.includes(c)));
}
