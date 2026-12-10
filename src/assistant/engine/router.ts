import type { Job } from '../jobs.js';

// Model routing (unit 6.7). Simple turns (status questions, confirmations, small talk) use the fast model; multi-step planning turns (a job is
// open and blocked or being planned, an agent plan, a blocker to resolve) may use a stronger one, set with ASSISTANT_PLANNER_MODEL. Unset: the
// planner is the same model, so nothing changes until the owner sets it. The decision is cheap and deterministic; the route logs the model used.

export type Tier = 'fast' | 'planner';

const PLANNING = /\b(create|set ?up|launch|schedule|plan|agent|mission|connect|import|campaign|sequence|every \d+|follow ?ups?|outreach)\b/i;
const STATUS = /^(how|what|whats|where|when|who|is|are|did|do|does|show|status|any)\b/i;

export function chooseTier(o: { message: string; confirmed?: boolean; openJobs?: Job[] }): Tier {
  const words = o.message.trim().split(/\s+/).filter(Boolean).length;
  if (o.confirmed) return 'fast'; // the server already applied the owner's yes: the model only reports
  if (o.openJobs?.some((j) => j.status === 'blocked' || j.status === 'planning')) return 'planner';
  if (words <= 6 || (STATUS.test(o.message.trim()) && !PLANNING.test(o.message))) return 'fast';
  return PLANNING.test(o.message) ? 'planner' : 'fast';
}
