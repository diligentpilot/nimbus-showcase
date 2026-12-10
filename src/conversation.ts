import type { Channel, LeadEvent } from './types.js';

// Conversation helpers shared by the strategist prompt, the writer and the engine.
// "Positive" = the lead is still talking to us and a human may need to act (everything except stop / already booked).
export const POSITIVE_INTENTS = ['interested', 'objection', 'not_now', 'unclear'] as const;

export function isPositiveIntent(intent: unknown): boolean {
  // Unknown or missing intent (older events) is treated as 'unclear'.
  const i = typeof intent === 'string' && intent ? intent : 'unclear';
  return (POSITIVE_INTENTS as readonly string[]).includes(i);
}

export function isInboundSignal(e: Pick<LeadEvent, 'kind' | 'payload'>): boolean {
  if (e.kind === 'message_received') return true;
  if (e.kind === 'call_ended') {
    const p = e.payload as { answered?: unknown; transcript?: unknown };
    return p.answered === true && typeof p.transcript === 'string' && p.transcript.trim().length > 0;
  }
  return false;
}

export interface AwaitingReply {
  channel: Channel | null;
  ts: string;
  text: string;
  intent: string;
  note: string;
}

const inboundText = (e: LeadEvent): string => {
  const p = e.payload as Record<string, unknown>;
  return String(typeof p.text === 'string' ? p.text : typeof p.transcript === 'string' ? p.transcript : '');
};

/**
 * The newest positive inbound message (or answered call with a transcript) that we have not answered yet:
 * it arrived after our last outbound message. Null when there is none. `timeline` is oldest first.
 */
export function awaitingReply(timeline: LeadEvent[]): AwaitingReply | null {
  let lastOut = -1;
  for (let i = 0; i < timeline.length; i++) if (timeline[i]!.kind === 'message_sent') lastOut = i;
  for (let i = timeline.length - 1; i > lastOut; i--) {
    const e = timeline[i]!;
    if (!isInboundSignal(e)) continue;
    const p = e.payload as Record<string, unknown>;
    if (!isPositiveIntent(p.intent)) continue;
    return { channel: e.channel, ts: e.ts, text: inboundText(e), intent: typeof p.intent === 'string' && p.intent ? p.intent : 'unclear', note: typeof p.note === 'string' ? p.note : '' };
  }
  return null;
}
