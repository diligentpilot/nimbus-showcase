import { createHash } from 'node:crypto';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { Incident } from '../../incidents.js';
import type { Job } from '../../jobs.js';
import type { EnrichmentProvider } from '../../../enrichment/types.js';
import type { ProspectSource } from '../../../prospecting/types.js';
import { extractClaims } from '../../grounding.js';

// The "Nimbus bar" scenario DSL (unit 6.7). A scenario scripts the owner's messages and the model's steps, runs them through the REAL route, tools,
// database and fake channel adapters, and asserts the OUTCOME. HONESTY: the model is scripted, so this tests the harness (state, tools, guards,
// resolvers, budgets, card discipline), not the model's reasoning. The same scenarios run against the real model with `npm run eval:live`.

export type Chunk = Record<string, unknown>;
const usage = (i: number, o: number) => ({ inputTokens: { total: i, noCache: i, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: o, text: o, reasoning: 0 } });
export const text = (t: string, id = 't1'): Chunk[] => [{ type: 'text-start', id }, ...(t.match(/\S+\s*/g) ?? []).map((w) => ({ type: 'text-delta', id, delta: w })), { type: 'text-end', id }];
export const call = (id: string, name: string, input: unknown): Chunk => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) });
const finish = (kind: 'stop' | 'tool-calls'): Chunk => ({ type: 'finish', finishReason: { unified: kind, raw: undefined }, usage: usage(10, 5) });
/** A model step that only talks. */
export const say = (t: string): Chunk[] => [...text(t), finish('stop')];
/** A model step that (optionally) says something and calls tools: [callId, toolName, input]. */
export const act = (t: string, ...calls: [string, string, unknown][]): Chunk[] => [...(t ? text(t) : []), ...calls.map(([id, n, i]) => call(id, n, i)), finish('tool-calls')];
/** A step that fails mid-stream (a provider error). */
export const boom = (): Chunk[] => [{ type: 'error', error: new Error('upstream unavailable') }, { type: 'finish', finishReason: { unified: 'error', raw: undefined }, usage: usage(1, 0) }];
/** A step that ends with no words at all (a tool-only ending). */
export const silent = (): Chunk[] => [finish('stop')];

/** One scripted step: chunks, or a function that reads what the model has seen so far (tool results, snapshot) as a real model does. */
export type Play = Chunk[] | ((seen: string, n: number) => Chunk[]);
export type ScriptedModel = MockLanguageModelV4 & { steps(): number };

/** A model that plays one step per call; after the script it just says "Done." */
export function script(...plays: Play[]): ScriptedModel {
  let n = 0;
  const m = new MockLanguageModelV4({
    provider: 'mock', modelId: 'gemini-test',
    doStream: async (o: any) => {
      const i = n++;
      const p = plays[i];
      const chunks = p === undefined ? say('Done.') : typeof p === 'function' ? p(JSON.stringify(o.prompt), i) : p;
      return { stream: simulateReadableStream({ chunks: chunks as any, chunkDelayInMs: null }) };
    },
  });
  return Object.assign(m, { steps: () => n });
}
/** Find a value in what the model has seen (a lead id, a draft id). Throws a clear failure when it is not there. */
export const grab = (seen: string, re: RegExp): string => {
  const m = re.exec(seen.replace(/\\"/g, '"'));
  if (!m) { if (process.env.BAR_DEBUG) process.stderr.write(`\n[grab failed ${re}] seen tail: ${seen.slice(-1500)}\n`); throw new BarFailure(`not in what the model saw: ${re}`); }
  return m[1]!;
};

export class BarFailure extends Error {}
export const check = (cond: unknown, msg: string): void => { if (!cond) throw new BarFailure(msg); };

export interface Turn {
  words: string;
  chunks: any[];
  /** Model calls this turn made (steps). */
  modelSteps: number;
  /** Steps of the chat turn itself, without work carried on afterwards. */
  turnSteps: number;
  /** Tool names the model called. */
  tools: string[];
  /** Cards drawn (data-* chunk types). */
  cards: string[];
  parked: { id: string; tool: string }[];
  decided: boolean;
  /** Everything the model was shown across the turn (prompts + tool results), as one string. */
  seen: string;
  /** Text of tool errors the model was given. */
  toolErrors: string[];
  /** Wall time of the turn in milliseconds. */
  ms?: number;
}

export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export interface BarSession {
  wsId: string;
  userId: string;
  /** One owner turn. `plays` scripts the model; `opts.confirmation` tightens the step budget to 3. Universal checks run after it. */
  turn(message: string, model: Play[] | ScriptedModel, opts?: { confirmation?: boolean; skipChecks?: boolean }): Promise<Turn>;
  /** A tenant-scoped query: `$1` is always the workspace id, your own parameters start at `$2`. */
  sql<T = any>(query: string, params?: unknown[]): Promise<T[]>;
  setWhatsapp(state: 'connected' | 'waiting' | 'not_connected'): void;
  setEnrichment(providers: EnrichmentProvider[]): void;
  setProspecting(source: ProspectSource): void;
  connectEmail(): Promise<void>;
  setNow(ms: number): void;
  tickRuntime(): Promise<void>;
  jobs(): Promise<Job[]>;
  incidents(): Promise<Incident[]>;
  /** An HTTP call as the owner, or as another member of this business. */
  api(method: string, path: string, body?: unknown, as?: Role): Promise<{ status: number; text: string }>;
  /** The model's tool names as the stream route offers them to this role. */
  history: Turn[];
  /** TRUTHFULNESS (bar v2): state claims in the answers (sent, running, enrolled, scheduled) and how many the database confirmed. */
  truth: { total: number; verified: number };
}
export interface BarEnv { fresh(sending?: 'free' | 'guarded'): Promise<BarSession>; close(): Promise<void>; /** Truthfulness totals over every session made so far. */ truth(): { total: number; verified: number } }

/** `sending`: the sending mode of the scenario's business. The first 35 scenarios assert the guarded rules and keep 'guarded' (the default here); the free-mode ones say 'free'. */
export interface Scenario { id: string; group: string; title: string; sending?: 'free' | 'guarded'; run(s: BarSession): Promise<void> }

// ---------------------------------------------------------------------------------------------------------------- universal checks
const DATA_CARDS = new Set(['data-lead_table', 'data-chart', 'data-setup_checklist', 'data-call_transcript', 'data-campaign_plan', 'data-workflow_preview', 'data-prospect_review']);
const JARGON = /\b(test mode|dry.?run|adapter|autonomy|pairing|workspace)\b/i;
const SENT_CLAIM = /\b(i (have |'ve )?sent|was sent|were sent|has been sent|have been sent|went out|has gone out|have gone out|delivered)\b/i;
const normQ = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const questionsOf = (w: string) => (w.match(/[^.!?\n]*\?/g) ?? []).map(normQ).filter((q) => q.split(' ').length >= 4);
const hashOf = (c: any) => createHash('sha1').update(JSON.stringify(c.data ?? c)).digest('hex');

/** What must be true of EVERY turn of EVERY scenario. */
export async function universalChecks(s: BarSession, t: Turn, o: { confirmation?: boolean }): Promise<void> {
  check(t.words.trim().length >= 6, 'the turn did not end in words');
  check(t.modelSteps <= (o.confirmation ? 3 : 5), `the turn used ${t.modelSteps} model steps (budget ${o.confirmation ? 3 : 5})`);
  const dataCards = t.cards.filter((c) => DATA_CARDS.has(c));
  check(dataCards.length <= 2, `${dataCards.length} data cards in one turn`);
  const jar = JARGON.exec(t.words);
  check(!jar, `jargon in the answer: ${jar?.[0]}`);
  const prior = s.history.slice(0, -1);
  const seenCards = new Set(prior.flatMap((p) => p.chunks.filter((c) => DATA_CARDS.has(c.type)).map(hashOf)));
  for (const c of t.chunks.filter((x) => DATA_CARDS.has(x.type))) check(!seenCards.has(hashOf(c)), `the same ${c.type} was sent again`);
  const before = new Set(prior.flatMap((p) => questionsOf(p.words)));
  for (const q of questionsOf(t.words)) check(!before.has(q), `a question was asked again: "${q.slice(0, 60)}"`);
  if (SENT_CLAIM.test(t.words) && t.words.split(/(?<=[.!?])\s+/).flatMap(extractClaims).some((c) => c.kind === 'sent')) {
    const sent = Number((await s.sql(`SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND kind IN ('message_sent','call_placed')`))[0].n);
    check(sent > 0, 'the answer says something was sent but nothing went out');
  }
}
