import { minutesOf, type Schedule, type StepRow, type WebChannel } from './model.js';

export interface RequestIntent {
  cadenceMinutes?: number;
  stepCount?: number;
  windowFrom?: string;
  windowTo?: string;
  audienceCount?: number;
  channel?: WebChannel;
}

export interface PlanMismatch {
  code: 'cadence_mismatch' | 'window_too_short' | 'step_count_mismatch' | 'channel_mismatch';
  line: string;
}

export interface PlanFix {
  id: string;
  label: string;
  change?: Record<string, unknown>;
}

export interface PlanCheckResult {
  timeline: string;
  mismatches: PlanMismatch[];
  fixes: PlanFix[];
  voiceOutcomeNote?: string;
}

const isOutbound = (s: StepRow) => s.kind === 'message' || s.kind === 'email' || s.kind === 'call';

function formatList(nums: number[]): string {
  if (nums.length <= 1) return nums.map(String).join('');
  if (nums.length === 2) return `${nums[0]} and ${nums[1]}`;
  return `${nums.slice(0, -1).join(', ')} and ${nums[nums.length - 1]}`;
}

function gapLabel(m: number): string {
  if (m % 1440 === 0) {
    const d = m / 1440;
    return d === 1 ? 'day' : `${d} days`;
  }
  if (m % 60 === 0) {
    const h = m / 60;
    return h === 1 ? 'hour' : `${h} hours`;
  }
  return m === 1 ? 'minute' : `${m} minutes`;
}

function unitNoun(steps: StepRow[], channels: WebChannel[]): string {
  const kinds = new Set(steps.filter(isOutbound).map((s) => s.channel));
  if (kinds.size === 1) {
    const k = [...kinds][0];
    if (k === 'voice') return steps.length === 1 ? 'call' : 'calls';
    if (k === 'whatsapp') return steps.length === 1 ? 'WhatsApp message' : 'WhatsApp messages';
    if (k === 'email') return steps.length === 1 ? 'email' : 'emails';
  }
  if (channels.length === 1) {
    if (channels[0] === 'call') return steps.length === 1 ? 'call' : 'calls';
    if (channels[0] === 'whatsapp') return steps.length === 1 ? 'WhatsApp message' : 'WhatsApp messages';
    if (channels[0] === 'email') return steps.length === 1 ? 'email' : 'emails';
  }
  return steps.length === 1 ? 'step' : 'steps';
}

/** Deterministic one-line timeline computed from the plan's steps and schedule, never written by the model. */
export function computeTimelineLine(steps: StepRow[], schedule: Schedule, channels: WebChannel[] = []): string {
  const outbound = steps.filter(isOutbound);
  const list = outbound.length ? outbound : steps;
  const n = list.length;
  const noun = unitNoun(list, channels);
  const gaps = list.slice(1).map((s) => s.delayMinutes);
  let cadence = '';
  if (n > 1 && gaps.length) {
    const allSame = gaps.every((g) => g === gaps[0]);
    if (allSame && gaps[0]! > 0) cadence = `, one every ${gapLabel(gaps[0]!)}`;
    else if (gaps.some((g) => g > 0)) cadence = `, at ${formatList(gaps)} min gaps`;
  }
  return `${n} ${noun}${cadence}, from ${schedule.from} to ${schedule.to}`;
}

/** Extract stated numbers/channel from the owner's request deterministically. */
export function extractRequestIntent(ownerText: string): RequestIntent {
  const t = ownerText.trim();
  if (!t) return {};
  const intent: RequestIntent = {};

  // Cadence: "every 5 minutes", "5-minute gaps", "gap of 5 minutes", "at 5 minute intervals", "5 min apart", "every 2 hours"
  const cadMin = /(?:every\s+(\d+)\s*(?:minutes?|mins?)|(\d+)[\s-]*(?:minutes?|mins?)[\s-]*(?:gaps?|apart|between|intervals?)|(?:gaps?|intervals?)\s+of\s+(\d+)\s*(?:minutes?|mins?)|(\d+)\s*m\s*apart)/i.exec(t);
  const cadHr = /every\s+(\d+)\s*(?:hr|hrs|hour|hours)/i.exec(t);
  if (cadMin) {
    const v = Number(cadMin[1] ?? cadMin[2] ?? cadMin[3] ?? cadMin[4]);
    if (v > 0 && v <= 10_080) intent.cadenceMinutes = v;
  } else if (cadHr) {
    const v = Number(cadHr[1]) * 60;
    if (v > 0 && v <= 10_080) intent.cadenceMinutes = v;
  }

  // Step count: "10 times", "10 calls", "4 messages", "5 steps"
  const countM = /\b(\d{1,2})\s*(?:test\s+)?(?:times|calls|call|messages|message|whatsapp messages|emails|email|steps|step)\b/i.exec(t);
  if (countM) {
    const c = Number(countM[1]);
    if (c >= 1 && c <= 20) intent.stepCount = c;
  }

  // Window: "from 22:45 to 23:30", "between 10:00 and 18:00"
  const winM = /\b(?:from|between)\s+(\d{1,2}:\d{2})\s+(?:to|and|-)\s+(\d{1,2}:\d{2})\b/i.exec(t);
  if (winM) {
    intent.windowFrom = winM[1]!.padStart(5, '0');
    intent.windowTo = winM[2]!.padStart(5, '0');
  }

  // Channel
  if (/\b(call|calls|voice|phone)\b/i.test(t) && !/\bwhatsapp\b/i.test(t)) intent.channel = 'call';
  else if (/\bwhatsapp\b/i.test(t) && !/\b(call|voice|email)\b/i.test(t)) intent.channel = 'whatsapp';
  else if (/\bemail\b/i.test(t) && !/\b(call|voice|whatsapp)\b/i.test(t)) intent.channel = 'email';

  return intent;
}

/** What the owner has asked for across their recent messages (oldest first). A later message overrides an earlier one, so "yes, go ahead" changes nothing. */
export function intentFromMessages(messages: string[]): RequestIntent {
  return messages.reduce<RequestIntent>((acc, m) => ({ ...acc, ...extractRequestIntent(m) }), {});
}

/** Compare the owner's stated numbers against the built plan's real schedule. Never blocks. */
export function checkPlanAgainstRequest(
  intent: RequestIntent,
  spec: { steps: StepRow[]; schedule: Schedule; channels: WebChannel[]; leadIds?: string[] },
): PlanCheckResult {
  const outbound = spec.steps.filter(isOutbound);
  const list = outbound.length ? outbound : spec.steps;
  const timeline = computeTimelineLine(list, spec.schedule, spec.channels);
  const mismatches: PlanMismatch[] = [];
  const fixes: PlanFix[] = [];

  const gaps = list.slice(1).map((s) => s.delayMinutes);
  const noun = unitNoun(list, spec.channels);

  // 1. Cadence mismatch (e.g. cumulative gaps 0, 5, 10, 15 instead of 5, 5, 5)
  if (intent.cadenceMinutes && list.length > 1) {
    const wrong = gaps.some((g) => g !== intent.cadenceMinutes);
    if (wrong) {
      mismatches.push({
        code: 'cadence_mismatch',
        line: `You asked for ${intent.cadenceMinutes} minutes between ${noun}; this plan has gaps of ${formatList(gaps)} minutes.`,
      });
      fixes.push({
        id: 'fix_cadence',
        label: `Set every gap to ${intent.cadenceMinutes} min`,
        change: { cadenceMinutes: intent.cadenceMinutes },
      });
    }
  }

  // 2. Window too short for total duration
  const totalMin = gaps.reduce((a, b) => a + b, 0);
  const fromMin = minutesOf(spec.schedule.from);
  const toMin = minutesOf(spec.schedule.to);
  const windowMinutes = toMin > fromMin ? toMin - fromMin : 24 * 60 - fromMin + toMin;
  if (list.length > 1 && totalMin > windowMinutes) {
    mismatches.push({
      code: 'window_too_short',
      line: `This plan takes ${totalMin} minutes across ${list.length} ${noun}, which is longer than the ${windowMinutes}-minute window (${spec.schedule.from}–${spec.schedule.to}).`,
    });
    const endTotal = (fromMin + totalMin + 15) % (24 * 60);
    const pad2 = (x: number) => String(x).padStart(2, '0');
    const newTo = `${pad2(Math.floor(endTotal / 60))}:${pad2(endTotal % 60)}`;
    fixes.push({
      id: 'widen_window',
      label: `Widen window to ${spec.schedule.from}–${newTo}`,
      change: { window: { from: spec.schedule.from, to: newTo } },
    });
  }

  // 3. Step count mismatch
  if (intent.stepCount && list.length !== intent.stepCount) {
    mismatches.push({
      code: 'step_count_mismatch',
      line: `You asked for ${intent.stepCount} ${intent.stepCount === 1 ? 'step' : 'steps'}, and this plan has ${list.length}.`,
    });
  }

  // 4. Voice outcome wait note
  const hasVoice = list.some((s) => s.channel === 'voice');
  const voiceOutcomeNote =
    hasVoice && list.length > 1
      ? `For calls, each wait (${intent.cadenceMinutes ? `${intent.cadenceMinutes} min` : 'between steps'}) starts after the previous call ends.`
      : undefined;

  return { timeline, mismatches, fixes, ...(voiceOutcomeNote ? { voiceOutcomeNote } : {}) };
}
