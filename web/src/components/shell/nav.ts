import { Bot, Cloud, Inbox, PhoneCall, Plug, Users, type LucideIcon } from 'lucide-react';

export type NavKey = 'nimbus' | 'agents' | 'people' | 'calls' | 'inbox' | 'integrations';
export interface NavItem { to: string; label: string; icon: LucideIcon; end?: boolean; key: NavKey; shortcut: string }
/** Left tiles, bottom tab bar and command palette all follow this list (English labels only). */
export const NAV: NavItem[] = [
  { to: '/', label: 'Nimbus', icon: Cloud, end: true, key: 'nimbus', shortcut: 'g n' },
  { to: '/agents', label: 'Agents', icon: Bot, key: 'agents', shortcut: 'g a' },
  { to: '/people', label: 'People', icon: Users, key: 'people', shortcut: 'g p' },
  { to: '/calls', label: 'Calls', icon: PhoneCall, key: 'calls', shortcut: 'g c' },
  { to: '/inbox', label: 'Inbox', icon: Inbox, key: 'inbox', shortcut: 'g i' },
  { to: '/integrations', label: 'Integrations', icon: Plug, key: 'integrations', shortcut: 'g t' },
];

/** Title shown in the top-row title tile until a page sets its own (PageHeader does). */
export function routeTitle(pathname: string): string {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (p === '/') return 'Nimbus';
  if (p === '/agents/new') return 'Add an agent';
  if (p === '/design') return 'Design system';
  if (p === '/credits') return 'Credits';
  const hit = NAV.find((n) => !n.end && (p === n.to || p.startsWith(`${n.to}/`)));
  if (hit) return p.startsWith('/agents/') ? 'Agent' : hit.label;
  return 'Nimbus';
}
