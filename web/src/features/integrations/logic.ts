import type { ChannelsState, EmailInput, SafeToday, WhatsappStatus } from '@/api/types';
import type { Tone } from '@/features/agents/logic';

export const WA_STATUS_LABEL: Record<WhatsappStatus, string> = { not_connected: 'Not connected', waiting: 'Waiting for scan', connected: 'Connected' };
export const WA_STATUS_TONE: Record<WhatsappStatus, Tone> = { not_connected: '', waiting: 'warn', connected: 'ok' };

export type IntegrationId = 'whatsapp' | 'email' | 'voice';

/** Voice is only "live" when the server really runs it for this business; otherwise we say so plainly (no health, no call counts). */
export const voiceLive = (v: ChannelsState['voice']) => (v.state ? v.state === 'ready' : v.status !== 'Test mode');
/** "Connected: Hindi reminder · +91••••3210" when a voice agent is set up and ready (real backend); null otherwise. */
export const voiceConnectedLine = (v: ChannelsState['voice']): string | null => (v.state === 'ready' && v.profile ? `Connected: ${v.profile.name} · ${v.profile.numberMasked}` : null);
const whenLabel = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'None yet');
/** Whether a channel can really send right now. Messages for a channel that is not connected are never sent. */
export function channelConnected(c: ChannelsState, id: IntegrationId): boolean {
  return id === 'whatsapp' ? c.whatsapp.status === 'connected' : id === 'email' ? c.email.connected : voiceLive(c.voice);
}
export const CHANNEL_WORD: Record<IntegrationId, string> = { whatsapp: 'WhatsApp', email: 'Email', voice: 'Voice calls' };
export interface TileFacts { id: IntegrationId; name: string; chip: string; tone: Tone; blurb: string; facts: [string, string][]; action: string; /** One plain line under the facts (how many more the channel can safely send today). */ note?: string }

/** "Your number can send up to 5 more today." (with safeguards off: what went out and the typical safe level). Null when the server did not say or the channel is not connected. */
export function capacityNote(s: SafeToday | undefined, word: string): string | null {
  if (!s) return null;
  if (s.pausedReason) return `${s.pausedReason}.`;
  if (s.remaining === null) return null;
  if (s.informational) return `Sent today ${s.sent}. A typical safe level for your ${word} is about ${s.cap}; nothing is held back.`;
  return s.remaining === 0 ? `Your ${word} has reached today's safe limit. The rest goes out as it frees up.` : `Your ${word} can send up to ${s.remaining} more today.`;
}

/** What each tile shows, derived from the channel state (no rendering here so it can be unit-tested). */
export function tileFacts(c: ChannelsState): TileFacts[] {
  const wa = c.whatsapp;
  const em = c.email;
  return [
    { id: 'whatsapp', name: 'WhatsApp', chip: WA_STATUS_LABEL[wa.status], tone: WA_STATUS_TONE[wa.status], blurb: 'Message customers and get their replies, all in one place.',
      facts: [['Number', wa.number ?? 'Not set'], ['Last message', /^\d{4}-\d\d-\d\dT/.test(wa.lastMessage ?? '') ? whenLabel(wa.lastMessage) : wa.lastMessage ?? 'None yet'], ['Health', wa.status === 'connected' ? 'Good' : 'No data']],
      action: wa.status === 'connected' ? 'Manage' : wa.status === 'waiting' ? 'Finish connecting' : 'Connect',
      ...(wa.status === 'connected' && capacityNote(wa.safeToday, 'number') ? { note: capacityNote(wa.safeToday, 'number')! } : {}) },
    { id: 'email', name: 'Email', chip: em.connected ? (em.status === 'paused' ? 'Paused' : em.status === 'waiting' ? 'Almost ready' : 'Connected') : 'Not connected', tone: em.connected ? (em.status === 'paused' || em.status === 'waiting' ? 'warn' : 'ok') : '', blurb: 'Send emails from your own address and read the replies in your Inbox.',
      facts: [['From', em.fromEmail ?? 'Not set'], ['Last test', em.lastTest ? `To ${em.lastTest}` : 'None yet'], ['Health', em.connected ? 'Good' : 'No data']],
      action: em.connected ? 'Manage' : 'Connect',
      ...(em.connected && capacityNote(em.safeToday, 'inbox') ? { note: capacityNote(em.safeToday, 'inbox')! } : {}) },
    voiceConnectedLine(c.voice)
      ? { id: 'voice', name: 'Voice calls', chip: 'Connected', tone: 'ok', blurb: voiceConnectedLine(c.voice)!,
          facts: [['Calls today', String(c.voice.callsToday)], ['Last call', whenLabel(c.voice.lastCall)], ['Last problem', c.voice.lastFailure ? `${c.voice.lastFailure.reason}, ${whenLabel(c.voice.lastFailure.at)}` : 'None']],
          action: 'View details' }
      : c.voice.state === 'incomplete'
      ? { id: 'voice', name: 'Voice calls', chip: 'Almost ready', tone: 'warn', blurb: 'Set up, but our team is still finishing it. No calls go out until then.',
          facts: [['Status', 'Being set up']], action: 'Ask our team' }
      : voiceLive(c.voice)
      ? { id: 'voice', name: 'Voice calls', chip: 'Managed by us', tone: 'info', blurb: 'AI voice calls to your customers. Our team sets this up and looks after it, so there is nothing for you to configure.',
          facts: [['Number', c.voice.number ?? 'Not set'], ['Calls today', String(c.voice.callsToday)], ['Health', c.voice.status === 'Needs attention' ? 'Needs attention' : 'Good']],
          action: 'View details' }
      : { id: 'voice', name: 'Voice calls', chip: 'Managed by us', tone: 'info', blurb: 'AI voice calls to your customers. Not set up yet. Our team will enable it for you.',
          facts: [['Status', 'Not set up yet']], action: 'Ask our team' },
  ];
}

export const checkPhoneNumberId = (v: string) => (!v.trim() ? 'Add the phone number ID to continue' : /^\d{8,20}$/.test(v.trim()) ? '' : 'The phone number ID is digits only, 8 to 20 of them');
export const checkToken = (v: string, saved?: boolean) => (v.trim() || saved ? (v.trim() && v.trim().length < 20 ? 'That token looks too short' : '') : 'Add the access token to continue');
export const checkFromEmail = (v: string) => (!v.trim() ? 'Add the sender address to continue' : /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? '' : 'Enter a valid email address');

export type EmailErrors = Partial<Record<'secret' | 'inboxName' | 'host' | 'port' | 'username' | 'fromName' | 'fromEmail' | 'replyTo', string>>;
/** `secretSaved` lets an already stored key or password stay blank (it is never shown again). */
export function emailErrors(i: EmailInput, secretSaved?: boolean): EmailErrors {
  const e: EmailErrors = {};
  if (i.provider === 'emailingagents') {
    const k = i.secret?.trim() ?? '';
    if (!k) { if (!secretSaved) e.secret = 'Paste your EmailingAgents API key to continue'; }
    else if (!k.startsWith('am_') || /\s/.test(k)) e.secret = 'That does not look like an EmailingAgents key. Keys start with am_';
    const n = i.inboxName?.trim() ?? '';
    if (n && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n)) e.inboxName = 'Use letters, numbers, dots and dashes only';
    return e;
  }
  if (i.provider === 'google' || i.provider === 'zoho') {
    if (!i.secret?.trim() && !secretSaved) e.secret = 'Paste your app password to continue';
    if (!i.fromName.trim()) e.fromName = 'Add the sender name to continue';
    const fe = checkFromEmail(i.fromEmail); if (fe) e.fromEmail = fe;
    return e;
  }
  if (i.provider === 'smtp') {
    if (!i.host?.trim()) e.host = 'Add the SMTP server to continue';
    if (!i.port?.trim()) e.port = 'Add the port'; else if (!/^\d{2,5}$/.test(i.port.trim())) e.port = 'The port is a number, like 587';
    if (!i.username?.trim()) e.username = 'Add the username to continue';
  }
  if (!i.secret?.trim() && !secretSaved) e.secret = i.provider === 'smtp' ? 'Add the password to continue' : 'Add the API key to continue';
  if (!i.fromName.trim()) e.fromName = 'Add the sender name to continue';
  const fe = checkFromEmail(i.fromEmail); if (fe) e.fromEmail = fe;
  if (i.replyTo?.trim() && checkFromEmail(i.replyTo)) e.replyTo = 'Enter a valid reply-to address';
  return e;
}

/** A fixed, fake QR-looking pattern (21x21) with the three finder squares. It encodes nothing: pairing is mocked. */
export function qrCells(size = 21): boolean[] {
  const cells: boolean[] = [];
  const finder = (x: number, y: number) => {
    const inBox = (ox: number, oy: number) => x >= ox && x < ox + 7 && y >= oy && y < oy + 7;
    const box = (ox: number, oy: number) => { const dx = x - ox, dy = y - oy; return dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4); };
    if (inBox(0, 0)) return box(0, 0);
    if (inBox(size - 7, 0)) return box(size - 7, 0);
    if (inBox(0, size - 7)) return box(0, size - 7);
    return null;
  };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const f = finder(x, y);
    const nearFinder = (x < 8 && y < 8) || (x >= size - 8 && y < 8) || (x < 8 && y >= size - 8);
    cells.push(f ?? (nearFinder ? false : ((x * 7 + y * 13 + x * y) % 5 < 2)));
  }
  return cells;
}
