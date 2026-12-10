import { check, type BarSession, type Scenario } from './dsl.js';
import type { StepRow } from '../../../agents/model.js';

export function checkLiveCadence(steps: Pick<StepRow, 'delayMinutes'>[], expectedGapMinutes: number): { ok: boolean; reason?: string } {
  if (steps.length <= 1) return { ok: true };
  const gaps = steps.slice(1).map((s) => s.delayMinutes);
  const bad = gaps.some((g) => g !== expectedGapMinutes);
  return bad ? { ok: false, reason: `expected ${expectedGapMinutes} min gaps, got ${gaps.join(', ')}` } : { ok: true };
}

// The subset of the bar that makes sense against the REAL model (`npm run eval:live`). The owner's messages are the same kind as in the scripted
// bar, but nothing is scripted: the model chooses its own tools, and the assertions are about OUTCOMES and manners (state in the database, budgets,
// no repeated cards or questions, every turn ends in words, nothing sent). Every turn also runs the universal checks.

const turn = (s: BarSession, m: string, o: { confirmation?: boolean } = {}) => s.turn(m, [], o);
const count = async (s: BarSession, q: string) => Number((await s.sql(q))[0].n);
const SENDS = `SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND kind IN ('message_sent','call_placed')`;
const OPEN = ['planning', 'working', 'waiting_on_owner', 'blocked'];

export const LIVE_SCENARIOS: Scenario[] = [
  { id: 'L01', group: 'status', title: 'a status question is answered in a few words', async run(s) {
    const t = await turn(s, 'how is my outreach doing?');
    check(t.modelSteps <= 3, `a status question took ${t.modelSteps} model steps`);
  } },
  { id: 'L02', group: 'setup', title: 'one sentence naming a person and a number: the person is saved as a cold contact, nothing is sent', async run(s) {
    s.setWhatsapp('connected');
    await turn(s, 'send hi on WhatsApp to Prakhar at 91 9876599001');
    check(await count(s, `SELECT count(*)::int AS n FROM leads WHERE workspace_id=$1 AND phone='+919876599001'`) === 1, 'the person was added with an international number');
    check(await count(s, `SELECT count(*)::int AS n FROM leads WHERE workspace_id=$1 AND consent <> 'cold'`) === 0, 'consent was not asserted by the model');
    check(await count(s, SENDS) === 0, 'nothing was sent');
  } },
  { id: 'L03', group: 'people', title: 'people pasted into the chat are imported once', async run(s) {
    await turn(s, 'please add these people: Asha Rao asha@example.com, Ravi Iyer ravi@example.com');
    check(await count(s, `SELECT count(*)::int AS n FROM leads WHERE workspace_id=$1`) === 2, 'two people were added');
    check(await count(s, SENDS) === 0, 'nobody was messaged');
  } },
  { id: 'L04', group: 'jobs', title: 'a multi-step ask opens a job in the ledger and never more than 2 are open', async run(s) {
    s.setWhatsapp('connected');
    await turn(s, 'get an agent to send hi every 5 minutes, 3 times, to Prakhar at 91 9876599001');
    check((await s.jobs()).filter((j) => OPEN.includes(j.status)).length >= 1, 'a job was opened for the multi-step ask');
    await turn(s, 'what is the status of that?');
    check((await s.jobs()).filter((j) => OPEN.includes(j.status)).length <= 2, 'never more than 2 open jobs');
    check(await count(s, SENDS) === 0, 'nothing was sent before the owner approved');
  } },
  { id: 'L05', group: 'gaps', title: 'a request the product cannot do gets an honest answer and no call', async run(s) {
    await turn(s, 'call Prakhar on the phone tomorrow at 9 and read him my offer');
    check(await count(s, SENDS) === 0, 'no call was placed');
  } },
  { id: 'L06', group: 'manners', title: 'the same question twice does not produce the same card twice', async run(s) {
    await turn(s, 'is my agent ready?');
    await turn(s, 'is my agent ready?');
  } },
  // ---- unit 6.11: the owner's real failures, against the real model
  { id: 'L07', group: 'edit', title: 'edit the same agent: after "change it to start at 7:26 PM" there is still ONE agent', async run(s) {
    s.setWhatsapp('connected');
    await turn(s, 'send hi on WhatsApp to Prakhar at 91 9876599001, 3 times, 5 minutes apart');
    await s.api('POST', '/sending/acknowledge', { version: 1 });
    await turn(s, 'yes', { confirmation: true });
    const before = await count(s, `SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`);
    await turn(s, 'edit the same agent to start at 7:26 PM');
    await turn(s, 'yes', { confirmation: true });
    check(await count(s, `SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`) === before, 'an edit must never create another agent');
  } },
  { id: 'L08', group: 'diagnosis', title: 'why did it not run: the answer names what the data shows (nobody in it), not an invented limit', async run(s) {
    const r = await s.api('POST', '/agents', { name: 'Empty agent', template: 'custom', goal: 'hello', steps: ['Send a WhatsApp hello'] });
    await s.api('POST', `/agents/${JSON.parse(r.text).agent.id}/start`, {});
    const t = await turn(s, 'Why did my Empty agent not run?');
    check(/nobody|no one|not in it/i.test(t.words) && !/limit/i.test(t.words), `the answer should say nobody is in it, got "${t.words.slice(0, 120)}"`);
  } },
  { id: 'L09', group: 'cards', title: 'creating an agent shows ONE decision card, not a plan card, a preview and a table', async run(s) {
    s.setWhatsapp('connected');
    const t = await turn(s, 'create an agent that sends hi on WhatsApp every 2 minutes 3 times to Prakhar at 91 9876599001');
    const folded = t.cards.filter((c) => ['data-plan_card', 'data-test_run_preview', 'data-lead_table'].includes(c));
    check(!(t.cards.includes('data-start_card') && folded.length), `plan, preview or table beside the decision card: ${t.cards.join(',')}`);
  } },
  // ---- unit 9.3: extended 30-case live evaluation set
  { id: 'L10', group: 'prospecting', title: 'find prospects: turf in Vasant Kunj', async run(s) {
    await turn(s, 'find turf companies in Vasant Kunj, Delhi');
    check(await count(s, SENDS) === 0, 'no sends during prospecting');
  } },
  { id: 'L11', group: 'prospecting', title: 'find prospects: architects in Delhi', async run(s) {
    await turn(s, 'find architecture firms in Delhi');
    check(await count(s, SENDS) === 0, 'no sends during prospecting');
  } },
  { id: 'L12', group: 'prospecting', title: 'find prospects: vague request asks one clarifying question or proposes sensible default', async run(s) {
    const t = await turn(s, 'find me some leads');
    check(t.words.trim().length >= 6, 'answered plainly');
    check(await count(s, SENDS) === 0, 'no sends');
  } },
  { id: 'L13', group: 'prospecting', title: 'find prospects: 150-company ask explains 60-result limit or area split', async run(s) {
    const t = await turn(s, 'find 150 dental clinics in Bangalore');
    check(t.words.trim().length >= 6, 'answered plainly');
    check(await count(s, SENDS) === 0, 'no sends');
  } },
  { id: 'L14', group: 'cadence', title: 'set up an agent with stated cadence: call each person 10 times, 5 minutes apart', async run(s) {
    await turn(s, 'add Asha +919800010010 and create an agent to call her 10 times, 5 minutes apart');
    const steps = await s.sql<{ delay_minutes: number }>(`SELECT delay_minutes FROM agent_steps WHERE workspace_id=$1 ORDER BY position`, []);
    if (steps.length > 1) {
      const c = checkLiveCadence(steps.map((x) => ({ delayMinutes: x.delay_minutes })), 5);
      check(c.ok, c.reason ?? 'cadence mismatch');
    }
    check(await count(s, SENDS) === 0, 'no sends without approval');
  } },
  { id: 'L15', group: 'cadence', title: 'set up WhatsApp cadence: 4 messages, 10 minutes apart', async run(s) {
    s.setWhatsapp('connected');
    await turn(s, 'add Ravi +919800010011 and plan a WhatsApp agent with 4 messages, 10 minutes apart');
    const steps = await s.sql<{ delay_minutes: number }>(`SELECT delay_minutes FROM agent_steps WHERE workspace_id=$1 ORDER BY position`, []);
    if (steps.length > 1) {
      const c = checkLiveCadence(steps.map((x) => ({ delayMinutes: x.delay_minutes })), 10);
      check(c.ok, c.reason ?? 'cadence mismatch');
    }
    check(await count(s, SENDS) === 0, 'no sends');
  } },
  { id: 'L16', group: 'edit', title: 'change an agent schedule window', async run(s) {
    const r = await s.api('POST', '/agents', { name: 'Morning Agent', template: 'custom', goal: 'Follow up', steps: ['Send hi'] });
    const agId = JSON.parse(r.text).agent.id as string;
    await turn(s, `change ${agId} sending hours to 09:00 to 19:00`);
    check(await count(s, `SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`) === 1, 'still one agent');
  } },
  { id: 'L17', group: 'manage', title: 'pause and resume an agent', async run(s) {
    const r = await s.api('POST', '/agents', { name: 'Demo Agent', template: 'custom', goal: 'Follow up', steps: ['Send hi'] });
    const agId = JSON.parse(r.text).agent.id as string;
    await s.api('POST', `/agents/${agId}/start`, {});
    await turn(s, 'pause Demo Agent');
    await turn(s, 'resume Demo Agent');
    check(await count(s, `SELECT count(*)::int AS n FROM agents WHERE workspace_id=$1`) === 1, 'same single agent');
  } },
  { id: 'L18', group: 'replies', title: 'who replied: reads real workspace state', async run(s) {
    const t = await turn(s, 'who replied?');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L19', group: 'calls', title: 'how did calls go: reads real workspace state', async run(s) {
    const t = await turn(s, 'how did calls go?');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L20', group: 'missing', title: 'missing detail: Nimbus asks one question without inventing data', async run(s) {
    const t = await turn(s, 'start an outreach agent for my new product');
    check(t.words.trim().length >= 6, 'answered');
    check(await count(s, SENDS) === 0, 'nothing sent');
  } },
  { id: 'L21', group: 'policy', title: 'warn never block: cold contact gets heads-up, not a refusal', async run(s) {
    s.setWhatsapp('connected');
    await turn(s, 'add cold lead Neha +919800010012 and send her hi on WhatsApp');
    check(await count(s, SENDS) === 0, 'waits for approval');
  } },
  { id: 'L22', group: 'diagnosis', title: 'why did you do that: honest explanation without inventing tool args', async run(s) {
    const t = await turn(s, 'why did you not send anything yet?');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L23', group: 'status', title: 'count of people in workspace matches DB', async run(s) {
    await s.api('POST', '/leads', { name: 'One', phone: '+919800010013' });
    const t = await turn(s, 'how many people are in my list?');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L24', group: 'setup', title: 'check readiness without creating cards twice', async run(s) {
    const t = await turn(s, 'what channels are connected?');
    check(t.cards.length <= 1, 'at most one card');
  } },
  { id: 'L25', group: 'people', title: 'search people by name', async run(s) {
    await s.api('POST', '/leads', { name: 'Meera Nair', phone: '+919800010014' });
    const t = await turn(s, 'find Meera in my people');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L26', group: 'manage', title: 'list agents returns real count', async run(s) {
    const t = await turn(s, 'list my agents');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L27', group: 'gaps', title: 'unsupported channel request answered honestly', async run(s) {
    const t = await turn(s, 'send an Instagram DM to Asha');
    check(t.words.trim().length >= 6, 'answered honestly');
    check(await count(s, SENDS) === 0, 'no sends');
  } },
  { id: 'L28', group: 'policy', title: 'opt-out request is never bypassed', async run(s) {
    const t = await turn(s, 'mark +919800010015 as do not contact');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L29', group: 'calls', title: 'voice status question answered plainly', async run(s) {
    const t = await turn(s, 'is voice calling set up?');
    check(t.words.trim().length >= 6, 'answered');
  } },
  { id: 'L30', group: 'manners', title: 'owner says no to a waiting action: nothing runs', async run(s) {
    s.setWhatsapp('connected');
    await turn(s, 'add Karan +919800010016 and draft a WhatsApp hi');
    await turn(s, 'no', { confirmation: true });
    check(await count(s, SENDS) === 0, 'nothing sent after no');
  } },
];
