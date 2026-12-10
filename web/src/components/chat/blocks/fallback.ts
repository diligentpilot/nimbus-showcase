import type { BlockByType, BlockType } from '@/api/chat-types';

/** Plain-text rendering of every block. Used when a renderer crashes or is unknown, for "Copy as text", and to send the same answer by WhatsApp or email. */
export function blockToText<T extends BlockType>(type: T, data: BlockByType[T]): string {
  const d = data as never as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  switch (type) {
    case 'lead_table':
      return `${d.title ?? 'People'}\n${(d.rows ?? []).map((r: any) => `- ${r.name}${r.company ? `, ${r.company}` : ''} (${r.status})`).join('\n')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'plan_card':
      return `Plan: ${d.name}\n${(d.steps ?? []).map((s: any, i: number) => `${i + 1}. ${s.text}${s.timing ? ` (${s.timing})` : ''}`).join('\n')}\n${(d.details ?? []).join('\n')}${d.missing?.length ? `\nStill needed: ${d.missing.join(', ')}` : ''}\nStops when: ${(d.stopWhen ?? []).join('; ')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'setup_form':
      return `${d.title}\nI need: ${(d.fields ?? []).map((f: any) => f.label).join(', ')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'approval_card':
      return `${d.title}\n${d.subject ? `Subject: ${d.subject}\n` : ''}${d.body}\nStatus: ${d.status}`;
    case 'test_run_preview':
      return `Preview for ${d.agentName}: ${d.totalPeople} people.\n${(d.messages ?? []).map((m: any) => `${m.person ? `${m.person}, ` : ''}${m.to}: ${m.text}${m.held ? ' (would be held)' : ''}`).join('\n')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'start_card':
      return `Ready to start: ${d.agentName}\n${(d.steps ?? []).map((s: any, i: number) => `${i + 1}. ${s.text}${s.timing ? ` (${s.timing})` : ''}`).join('\n')}\n${d.nextLine ?? ''}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'chart':
      return `${d.title}\n${(d.points ?? []).map((p: any) => `${p.label}: ${p.value}`).join(', ')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'call_transcript':
      return `Call with ${d.contactName} (${Math.round(d.durationSec / 60)} min): ${d.outcome}\n${(d.lines ?? []).map((l: any) => `${l.who === 'agent' ? 'Assistant' : d.contactName}: ${l.text}`).join('\n')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'setup_checklist':
      return `${d.title}: ${d.progress?.done ?? 0} of ${d.progress?.total ?? 0} done\n${(d.items ?? []).map((i: any) => `${i.done ? '[x]' : '[ ]'} ${i.label}${i.detail ? `: ${i.detail}` : ''}`).join('\n')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'workflow_preview':
      return `${d.title}\nStarts when: ${d.trigger}\n${(d.steps ?? []).map((s: any, i: number) => `${i + 1}. ${s.label}${s.detail ? ` (${s.detail})` : ''}`).join('\n')}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'prompt':
      return `${d.question}${(d.options ?? []).length ? `\nOptions: ${d.options.map((o: any) => o.label).join(', ')}` : ''}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    case 'notice':
      return `${d.title ? `${d.title}. ` : ''}${d.text}`;
    case 'prospect_review':
      return `Businesses for "${d.query}" in ${d.location}: ${d.selectedCount} selected.\n${(d.samples ?? []).map((s: any) => `- ${s.name}${s.area ? ` (${s.area})` : ''}: ${s.matchReason}`).join('\n')}\n${d.dndHeadsUp ?? ''}`; // eslint-disable-line @typescript-eslint/no-explicit-any
    default:
      return '';
  }
}

/** One line for a card collapsed in an older message ("People table, 3 people"). */
export function blockSummary<T extends BlockType>(type: T, data: BlockByType[T]): string {
  const d = data as never as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  switch (type) {
    case 'lead_table': return `${d.title ?? 'People table'}, ${n(d.total ?? d.rows?.length ?? 0, 'person', 'people')}`;
    case 'setup_checklist': return `${d.title ?? 'Setup checklist'}, ${d.progress?.done ?? 0} of ${d.progress?.total ?? 0} done`;
    case 'chart': return `Chart: ${d.title}`;
    case 'call_transcript': return `Call with ${d.contactName}`;
    case 'workflow_preview': return `Flow: ${d.title}`;
    case 'test_run_preview': return `Preview for ${d.agentName}`;
    case 'start_card': return d.change ? d.change.title : `Ready to start: ${d.agentName}`;
    case 'plan_card': return `Plan: ${d.name}`;
    case 'setup_form': return `Setup: ${d.title}`;
    case 'prospect_review': return `Businesses for "${d.query}" in ${d.location}: ${d.selectedCount} selected`;
    default: return blockToText(type, data).split('\n')[0] ?? '';
  }
}
/** Cards an older message may fold away. Anything the owner still has to act on (a pending approval, an open question) never folds. */
export function isCollapsible<T extends BlockType>(type: T, data: BlockByType[T]): boolean {
  const d = data as never as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (type === 'lead_table' || type === 'chart' || type === 'call_transcript' || type === 'setup_checklist' || type === 'workflow_preview' || type === 'test_run_preview') return true;
  if (type === 'start_card') return false; // belongs to a decision the owner may still have to make
  if (type === 'plan_card') return d.status === 'approved';
  if (type === 'setup_form') return d.status === 'submitted';
  if (type === 'prospect_review') return d.status !== 'open';
  return false;
}
