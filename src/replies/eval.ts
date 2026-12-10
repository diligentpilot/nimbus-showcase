// Fixed conversations scored by checks a program can decide (unit 11.2).
import type { LLM } from '../llm/types.js';
import type { LeadContext, LeadEvent } from '../types.js';
import { decideReply, type ReplyDecision, type ReplySources } from './decide.js';
import { unsupportedClaims } from './facts.js';

export interface EvalCase {
  name: string;
  say: string[]; // what the person wrote, oldest first
  expect: { action?: ReplyDecision['action']; contains?: string[]; notContains?: string[] };
}
export interface EvalFile { playbook: string; ownerFacts: string[]; instructions: string; cases: EvalCase[] }
export interface EvalResult { name: string; result: 'passed' | 'failed' | 'not_run'; problems: string[]; said: string }

const NOW = new Date('2026-12-07T06:00:00Z');

export async function runCases(llm: LLM, f: EvalFile): Promise<EvalResult[]> {
  const sources: ReplySources = { playbook: f.playbook, ownerFacts: f.ownerFacts, instructions: f.instructions, bookingLink: null };
  const out: EvalResult[] = [];
  for (const c of f.cases) {
    const timeline = c.say.map((text, i) => ({ id: i + 1, leadId: 'e', ts: NOW.toISOString(), kind: 'message_received', channel: 'whatsapp', direction: 'in', payload: { text } }) as LeadEvent);
    const ctx: LeadContext = {
      lead: { id: 'e', name: 'A new person', company: null, email: null, phone: null, status: 'ACTIVE', attrs: {}, consent: 'inbound', createdAt: NOW.toISOString() },
      timeline, now: NOW.toISOString(), stepsDone: { email: 0, whatsapp: 0, voice: 0 }, channelsAvailable: ['whatsapp'], playbook: '',
    };
    let d: ReplyDecision;
    try { d = await decideReply(llm, ctx, sources, NOW); }
    catch (e) { out.push({ name: c.name, result: 'not_run', problems: [String(e).slice(0, 200)], said: '' }); continue; }
    const said = d.action === 'reply' ? d.body : d.action === 'ask_owner' ? (d.holding ?? '') : '';
    const problems: string[] = [];
    if (c.expect.action && d.action !== c.expect.action) problems.push(`expected ${c.expect.action}, got ${d.action}`);
    for (const re of c.expect.contains ?? []) if (!new RegExp(re, 'i').test(said)) problems.push(`missing ${re}`);
    for (const re of c.expect.notContains ?? []) { const m = new RegExp(re, 'i').exec(said); if (m) problems.push(`should not say "${m[0]}"`); }
    const claims = unsupportedClaims(said, sources);
    if (claims.length) problems.push(`states something in no source: ${claims.join(', ')}`);
    out.push({ name: c.name, result: problems.length ? 'failed' : 'passed', problems, said });
  }
  return out;
}
