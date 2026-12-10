import type { ScopedDb } from '../tenancy/scope.js';
import type { StepRow } from './model.js';
import { getSteps, listAgents, type AgentRow } from './store.js';

// The duplicate guard (unit 6.11). The owner's complaint: "edit the same agent" created a third near-identical agent. Before Nimbus proposes
// or launches a new agent it looks for an existing one with the same audience and near-identical steps; a match means "update it instead".

export interface Similar { agentId: string; name: string; status: string; people: number; score: number; sameAudience: boolean; exact: boolean }

const words = (steps: Pick<StepRow, 'body' | 'kind' | 'channel'>[]) => new Set(steps.flatMap((s) => `${s.channel ?? s.kind} ${s.body}`.toLowerCase().replace(/[^a-z0-9{}_ ]+/g, ' ').split(/\s+/).filter((w) => w.length > 1)));
const jaccard = (a: Set<string>, b: Set<string>) => { if (!a.size && !b.size) return 1; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Existing agents (not archived) that look like the plan: the same people (or both open to new people) and similar steps or the same name. */
export async function findSimilar(db: ScopedDb, plan: { name: string; steps: StepRow[]; leadIds?: string[] }, o: { ignoreAgentId?: string } = {}): Promise<Similar[]> {
  const out: Similar[] = [];
  const mine = new Set(plan.leadIds ?? []);
  for (const a of await listAgents(db)) {
    if (a.stopRules.archived || a.id === o.ignoreAgentId) continue;
    const steps = await getSteps(db, a.id);
    const enr = (await db.query<{ lead_id: string; state: string }>(`SELECT lead_id, state FROM agent_enrollments WHERE workspace_id=$WS AND agent_id=$1`, [a.id])).map((r) => r.lead_id);
    const theirs = new Set([...(a.stopRules.onlyLeads ?? []), ...enr]);
    const sameAudience = mine.size ? [...mine].some((id) => theirs.has(id)) : !a.stopRules.onlyLeads?.length;
    const score = jaccard(words(plan.steps), words(steps));
    const sameName = norm(a.name) === norm(plan.name);
    if (!sameAudience && !sameName) continue;
    if (score < 0.5 && !sameName) continue;
    out.push({ agentId: a.id, name: a.name, status: a.status, people: enr.length, score: Math.round(score * 100) / 100, sameAudience, exact: sameAudience && score >= 0.8 });
  }
  return out.sort((x, y) => y.score - x.score).slice(0, 5);
}

/** The one sentence the owner reads. */
export const duplicateLine = (s: Similar[]) => `You already have ${s.length === 1 ? `"${s[0]!.name}"` : `${s.length} similar agents (${s.slice(0, 3).map((x) => `"${x.name}"`).join(', ')})`} for this. Update ${s.length === 1 ? 'it' : 'one of them'} instead?`;

/** Groups of near-identical agents among the running or paused ones (for the one-time cleanup suggestion). */
export async function duplicateGroups(db: ScopedDb): Promise<AgentRow[][]> {
  const agents = (await listAgents(db)).filter((a) => !a.stopRules.archived && a.status !== 'draft' && a.template !== 'responder');
  const steps = new Map<string, StepRow[]>();
  for (const a of agents) steps.set(a.id, await getSteps(db, a.id));
  const used = new Set<string>(); const groups: AgentRow[][] = [];
  for (const a of agents) {
    if (used.has(a.id)) continue;
    const g = [a, ...agents.filter((b) => b.id !== a.id && !used.has(b.id) && (norm(a.name) === norm(b.name) || jaccard(words(steps.get(a.id)!), words(steps.get(b.id)!)) >= 0.7))];
    if (g.length > 1) { g.forEach((x) => used.add(x.id)); groups.push(g); }
  }
  return groups;
}
