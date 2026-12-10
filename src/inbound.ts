import { inWindow, nextWindowStart, type PolicyConfig } from './policy.js';
import { ackTemplate, fillTemplate } from './playbook.js';
import { awaitingReply } from './conversation.js';
import type { Action, Decision, Lead, LeadContext, LeadEvent, Strategist } from './types.js';

// Inbound speed-to-lead cadence. DETERMINISTIC: no LLM, no research, no writer. Every message body is built here
// from the playbook template, so the first touch never waits on a model.
//
//   call at 0          (+ email acknowledgement at 0 if there is an email)
//   WhatsApp at +2 min only if the call went unanswered (at 0 if voice is unavailable); throttle block degrades to email
//   call at +30 min, call at +4 h, WhatsApp/email next morning at window start, final attempt on day 3, then complete.
// Anyone who connected (answered call or replied) gets one recap message next morning instead of more calls.

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface InboundOpts {
  business?: string; // COMPANY_NAME
  founder?: string; // FOUNDER_NAME
  autoFirstTouch?: boolean; // INBOUND_AUTO_FIRST_TOUCH: the deterministic first touch skips the approval queue
}

/** Steps that make up the deterministic first touch (call + acknowledgement templates). */
export const FIRST_TOUCH_TAGS = ['first_call', 'ack_email', 'ack_whatsapp'] as const;

export const isInbound = (lead: Pick<Lead, 'attrs'>): boolean => lead.attrs?.inbound === true;

function tzOffsetMs(utcMs: number, tz: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - utcMs;
}
/** UTC instant of local midnight, `plusDays` calendar days after the local day containing `d`. */
export function localMidnight(d: Date, tz: string, plusDays = 0): Date {
  const [y, m, day] = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d).split('-').map(Number);
  const guess = Date.UTC(y!, m! - 1, day! + plusDays);
  let t = guess - tzOffsetMs(guess, tz);
  t = guess - tzOffsetMs(t, tz);
  return new Date(t);
}

/** First whole minute at or after `from` that is inside the contact window (exact: 09:00, not 09:07). */
export function exactWindowStart(from: Date, cfg: PolicyConfig): Date {
  if (inWindow(from, cfg)) return from;
  const c = nextWindowStart(from, cfg);
  let t = new Date(Math.floor(c.getTime() / MIN) * MIN);
  while (t.getTime() - MIN > from.getTime() && inWindow(new Date(t.getTime() - MIN), cfg)) t = new Date(t.getTime() - MIN);
  return t;
}

/** The SLA clock starts at arrival, or at window start when the lead arrives outside the contact window. */
export function slaStartFor(received: Date, cfg: PolicyConfig): Date {
  return exactWindowStart(received, cfg);
}

interface Step { tag: string; due: number; kind: 'call' | 'ack_email' | 'ack_wa' | 'wa_or_email' | 'recap' }

const firstName = (l: Lead) => l.name.split(/\s+/)[0] || 'there';
const asText = (v: unknown) => (typeof v === 'string' ? v : '');
const STOP_LINE = 'Reply STOP to opt out.';
/** The opt-out footer, on its own line, for every channel (email and WhatsApp alike). Text that already says STOP is left alone. */
export const withStop = (t: string) => (/\bSTOP\b/.test(t) ? t : `${t.trimEnd()}\n\n${STOP_LINE}`);

function enquiryOf(lead: Lead): string {
  const a = lead.attrs ?? {};
  const bits = [asText(a.interest), asText(a.message)].filter(Boolean);
  return bits.join(' - ').slice(0, 160);
}

export function callObjective(lead: Lead, business: string, stage: 'first' | 'retry' | 'final'): string {
  const enq = enquiryOf(lead);
  const about = enq ? ` They enquired about: ${enq}.` : '';
  if (stage === 'first') {
    return `Inbound enquiry call to ${lead.name} for ${business}.${about} Say you are an AI assistant calling about their enquiry, ask permission to continue, ask the qualification questions, and offer a short meeting with the founder.`;
  }
  return `Follow-up call to ${lead.name} for ${business}: they asked to be contacted and we have not connected yet.${about} Same approach: AI disclosure, permission, qualification questions, offer a short founder meeting.${stage === 'final' ? ' This is the final attempt; be brief.' : ''}`;
}

export type ReplyScript = 'devanagari' | 'hinglish' | 'english';

// Common Romanised-Hindi words. Two distinct hits mean Hinglish; English words (price, call, demo) are deliberately not listed.
const HINGLISH_WORDS = new Set([
  'haan', 'han', 'hai', 'hain', 'hun', 'hoon', 'ho', 'nahi', 'nahin', 'kya', 'kab', 'kal', 'aaj', 'baje', 'shaam', 'subah', 'raat', 'baat', 'karo', 'karna', 'kar',
  'sakte', 'sakta', 'sakti', 'bhej', 'bhejo', 'bhi', 'aap', 'aapka', 'aapki', 'mujhe', 'mera', 'meri', 'humein', 'hume', 'chahiye', 'theek', 'thik', 'accha', 'acha',
  'ke', 'ki', 'ka', 'ko', 'se', 'mein', 'main', 'pe', 'par', 'abhi', 'zaroor', 'jaldi', 'dijiye', 'dijie', 'batao', 'bataiye', 'lekin', 'magar', 'aur', 'toh', 'to', 'wala',
]);
const HINGLISH_STRONG = new Set(['haan', 'hun', 'hoon', 'nahi', 'kya', 'baje', 'shaam', 'sakte', 'bhej', 'bhejo', 'mujhe', 'chahiye', 'zaroor', 'theek', 'thik', 'aapka', 'aapki', 'kal']);

/** Which script/language style a reply is written in: Devanagari, Romanised Hindi (Hinglish) or English. */
export function detectScript(text: string): ReplyScript {
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (!letters) return 'english';
  const dev = (text.match(/[\u0900-\u097F]/g) ?? []).length;
  if (dev / letters.length > 0.2) return 'devanagari';
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  let hits = 0, strong = 0;
  for (const w of words) {
    if (HINGLISH_WORDS.has(w)) hits++;
    if (HINGLISH_STRONG.has(w)) strong++;
  }
  return strong >= 1 && hits >= 2 ? 'hinglish' : 'english';
}

/**
 * The deterministic acknowledgement used when no model-written reply is possible (strategist stalled or failed).
 * Says only that a person has the message and will reply with the details: no price, no time, no commitment, no invented fact.
 */
export function replyAckText(o: { name: string; business?: string; text?: string; script?: ReplyScript }): { script: ReplyScript; body: string } {
  const script = o.script ?? detectScript(o.text ?? '');
  const first = o.name.split(/\s+/)[0] || 'there';
  const biz = o.business?.trim();
  if (script === 'devanagari') {
    return { script, body: `नमस्ते ${first}, आपके जवाब के लिए धन्यवाद। आपका संदेश ${biz ? `${biz} की` : 'हमारी'} टीम तक पहुँच गया है और कोई व्यक्ति जल्द ही विवरण के साथ आपको जवाब देगा।` };
  }
  if (script === 'hinglish') {
    return { script, body: `Hi ${first}, aapke reply ke liye thank you. Aapka message ${biz ? `${biz} ki` : 'hamari'} team tak pahunch gaya hai aur koi vyakti jaldi hi details ke saath aapko reply karega.` };
  }
  return { script, body: `Hi ${first}, thanks for getting back to us. A person from ${biz || 'our team'} has your message and will reply shortly with the details.` };
}

export function makeInboundStrategist(cfg: PolicyConfig, opts: InboundOpts = {}): Strategist {
  const business = opts.business || 'our team';
  const founder = opts.founder || 'the founder';

  return async (ctx: LeadContext): Promise<Decision> => {
    const lead = ctx.lead;
    const nowD = new Date(ctx.now);
    const now = nowD.getTime();
    const wake = (at: number, reason: string): Action => ({ type: 'schedule_wake', at: new Date(Math.max(at, now + 1000)).toISOString(), reason });

    if (!inWindow(nowD, cfg)) {
      const at = exactWindowStart(nowD, cfg);
      return { actions: [wake(at.getTime(), 'inbound: outside contact window, first touch at window start')], rationale: 'inbound: outside the contact window, waiting for window start' };
    }

    // The lead wrote back (or talked to the voice agent) with interest or an objection and nobody has answered: reply first with a short
    // deterministic acknowledgement, THEN ask for a human. Never invents facts, prices or times.
    const aw = awaitingReply(ctx.timeline);
    if (aw && (aw.intent === 'interested' || aw.intent === 'objection')) {
      const ch = aw.channel === 'email' || aw.channel === 'whatsapp' ? aw.channel : undefined;
      const use = ch && ctx.channelsAvailable.includes(ch) ? ch : ctx.channelsAvailable.includes('email') ? 'email' : ctx.channelsAvailable.includes('whatsapp') ? 'whatsapp' : undefined;
      const first = firstName(lead);
      const text = `Hi ${first}, thanks for getting back to us. A person from ${business} has your message and will reply shortly with the details.`;
      const acts: Action[] = [];
      if (use === 'whatsapp') acts.push({ type: 'send_message', channel: 'whatsapp', intent: 'acknowledge the reply, a person will follow up', body: withStop(text), tag: 'reply_ack' });
      else if (use === 'email') acts.push({ type: 'send_message', channel: 'email', intent: 'acknowledge the reply, a person will follow up', subject: 'Re: your enquiry', body: text, tag: 'reply_ack' });
      acts.push({ type: 'escalate', note: `${first}${lead.company ? ` (${lead.company})` : ''} replied (${aw.intent}) on ${aw.channel ?? 'a call'}: "${aw.text.replace(/\s+/g, ' ').trim().slice(0, 300)}". We sent a short acknowledgement saying a person will reply. They need a real answer from you.` });
      return { actions: acts, rationale: 'inbound: lead replied with interest, acknowledge then hand to a human' };
    }

    const sla = Date.parse(asText(lead.attrs?.sla_start_at)) || Date.parse(asText(lead.attrs?.received_at)) || Date.parse(lead.createdAt);
    const t0 = Math.min(sla, now);
    const tags = new Set(ctx.touchTags ?? []);
    const av = ctx.channelsAvailable;
    const voice = av.includes('voice'), wa = av.includes('whatsapp'), em = av.includes('email');
    const tl = ctx.timeline;

    // A step whose sends keep failing is given up after 3 errors so a dead adapter cannot loop forever.
    const errorsFor = (tag: string) => tl.filter((e) => e.kind === 'error' && (e.payload as any)?.action?.tag === tag).length;
    // A step whose channel is permanently blocked for this lead (e.g. WhatsApp cap per lead) is skipped, not retried forever.
    const permBlocked = (tag: string) => tl.some((e) => e.kind === 'policy_block' && (e.payload as any)?.action?.tag === tag && /max whatsapp messages|whatsapp paused|not usable/i.test(String((e.payload as any).reason)));
    const done = (tag: string) => tags.has(tag) || errorsFor(tag) >= 3 || permBlocked(tag);

    const answered = tl.some((e) => e.kind === 'call_ended' && (e.payload as any).answered === true);
    const replied = tl.some((e) => e.kind === 'message_received');
    const connected = answered || replied;

    const morning = localMidnight(new Date(t0), cfg.tz, 1).getTime() + cfg.windowStartHour * HOUR;
    const day3 = localMidnight(new Date(t0), cfg.tz, 3).getTime() + (cfg.windowStartHour + 1) * HOUR;

    // When can the "call unanswered" WhatsApp go? 2 min after arrival and after the call has ended unanswered;
    // if no result has arrived, assume it is still ringing/in progress and wait up to 5 min after the call was placed.
    const fc = [...tl].reverse().find((e) => e.kind === 'call_placed' && (e.payload as any).tag === 'first_call');
    let waDue = t0 + 2 * MIN;
    if (voice || fc) {
      if (fc) {
        const fcTs = Date.parse(fc.ts);
        const ended = tl.find((e) => e.kind === 'call_ended' && Date.parse(e.ts) >= fcTs);
        waDue = ended ? Math.max(t0 + 2 * MIN, Date.parse(ended.ts)) : Math.max(t0 + 2 * MIN, fcTs + 5 * MIN);
      }
    } else waDue = t0;

    let steps: Step[] = [];
    if (connected) {
      steps = [{ tag: 'recap', due: morning, kind: 'recap' }];
    } else {
      if (voice) steps.push({ tag: 'first_call', due: t0, kind: 'call' });
      if (em) steps.push({ tag: 'ack_email', due: t0, kind: 'ack_email' });
      if (wa) steps.push({ tag: 'ack_whatsapp', due: waDue, kind: 'ack_wa' });
      if (voice) steps.push({ tag: 'call_2', due: t0 + 30 * MIN, kind: 'call' }, { tag: 'call_3', due: t0 + 4 * HOUR, kind: 'call' });
      if (wa || em) steps.push({ tag: 'morning', due: morning, kind: 'wa_or_email' });
      steps.push({ tag: 'final', due: day3, kind: voice ? 'call' : 'wa_or_email' });
      steps = steps.filter((s) => s.kind !== 'wa_or_email' || wa || em);
    }
    steps = steps.map((s, i) => ({ s, i })).sort((a, b) => a.s.due - b.s.due || a.i - b.i).map((x) => x.s);
    const pending = steps.filter((s) => !done(s.tag));

    if (!pending.length) {
      const last = steps.length ? steps[steps.length - 1]!.due : now;
      if (now < last + 6 * HOUR) return { actions: [wake(last + 6 * HOUR, 'inbound: waiting before closing out')], rationale: 'inbound: cadence finished, closing out soon' };
      return { actions: [{ type: 'complete', reason: connected ? 'inbound: connected, recap sent' : 'inbound: cadence finished with no connection' }], rationale: 'inbound: no steps left' };
    }

    const actions: Action[] = [];
    let calls = 0, msgs = 0;
    const first = firstName(lead);
    const base = fillTemplate(ackTemplate(ctx.playbook), { name: first, business });
    const emailAction = (tag: string, intent: string, subject: string, body: string): Action => ({ type: 'send_message', channel: 'email', intent, subject, body, tag });
    const dueNow = pending.filter((s) => s.due <= now);
    let nextDue: number | undefined = pending.find((s) => s.due > now)?.due;

    for (const s of dueNow) {
      if (s.kind === 'call') {
        if (calls) { nextDue = Math.min(nextDue ?? Infinity, now + cfg.inboundMinMinutesBetweenSameChannel * MIN); continue; }
        calls++;
        const stage = s.tag === 'first_call' ? 'first' : s.tag === 'final' ? 'final' : 'retry';
        actions.push({ type: 'place_call', objective: callObjective(lead, business, stage), tag: s.tag });
        continue;
      }
      if (msgs >= 2) { nextDue = Math.min(nextDue ?? Infinity, now + MIN); continue; }
      msgs++;
      if (s.kind === 'ack_email') {
        actions.push(emailAction('ack_email', 'inbound acknowledgement', `Thanks for your enquiry, ${first}`, `${base}\n\nYou can also reply to this email with a time that suits you.`));
      } else if (s.kind === 'ack_wa') {
        // The acknowledgement email normally went at t0 already; a second one would be noise, so only attach the email fallback if it did not.
        const fb = em && !tags.has('ack_email') ? { channel: 'email' as const, intent: 'inbound acknowledgement (WhatsApp unavailable)', subject: `Thanks for your enquiry, ${first}`, body: `${base}\n\nYou can reply to this email with a time that suits you.` } : undefined;
        actions.push({ type: 'send_message', channel: 'whatsapp', intent: 'inbound acknowledgement', body: withStop(base), tag: 'ack_whatsapp', ...(fb ? { fallback: fb } : {}) });
      } else {
        // morning / final / recap messages
        const text = s.kind === 'recap'
          ? `Hi ${first}, thanks for speaking with ${business}. If you would like a short meeting with ${founder}, reply with a day and time that suits you.`
          : s.tag === 'final'
            ? `Hi ${first}, ${business} here. We have tried to reach you about your enquiry. If you still want to talk, reply with a good time for a short call with ${founder}.`
            : `Hi ${first}, ${business} here. We could not reach you yesterday about your enquiry. When is a good time for a short call with ${founder}?`;
        const useWa = wa;
        const subject = `Following up on your enquiry, ${first}`;
        if (useWa) {
          actions.push({
            type: 'send_message', channel: 'whatsapp', intent: `inbound ${s.tag} follow-up`, body: withStop(text), tag: s.tag,
            ...(em ? { fallback: { channel: 'email' as const, intent: `inbound ${s.tag} follow-up`, subject, body: text } } : {}),
          });
        } else actions.push(emailAction(s.tag, `inbound ${s.tag} follow-up`, subject, text));
      }
    }
    const remaining = pending.filter((s) => !dueNow.includes(s));
    const skipped = dueNow.filter((s) => !actions.some((a) => (a as any).tag === s.tag));
    if (skipped.length) nextDue = Math.min(nextDue ?? Infinity, now + MIN);
    if (remaining.length) nextDue = Math.min(nextDue ?? Infinity, remaining[0]!.due);
    actions.push(wake(nextDue ?? now + HOUR, 'inbound: next cadence step'));
    return { actions, rationale: `inbound cadence: ${dueNow.map((s) => s.tag).join(', ') || 'waiting'}${connected ? ' (connected)' : ''}` };
  };
}

/** True once every applicable first-touch step (call, acknowledgements) has been issued, or the person connected. */
export function firstTouchComplete(ctx: LeadContext): boolean {
  const tags = new Set(ctx.touchTags ?? []);
  const av = ctx.channelsAvailable;
  const connected = ctx.timeline.some((e) => (e.kind === 'call_ended' && (e.payload as any).answered === true) || e.kind === 'message_received');
  const need = [av.includes('voice') && 'first_call', av.includes('email') && 'ack_email', av.includes('whatsapp') && !connected && 'ack_whatsapp'].filter(Boolean) as string[];
  if (!need.length) return tags.size > 0 || connected;
  return need.every((t) => tags.has(t));
}

export function eventTags(ev: LeadEvent): string | undefined {
  const p = ev.payload as any;
  return p?.tag ?? p?.action?.tag;
}
