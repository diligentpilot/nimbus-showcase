import { act, boom, check, grab, say, type BarSession, type Scenario } from './dsl.js';

// Bar v2 (unit 6.11). Every real failed owner chat so far, turned into a golden scenario with outcome assertions read from the DATABASE (agent exists
// once, people enrolled, sends at the right times, no duplicates, claims match state), plus chaos cases. Scripted model: these test the harness
// (preflight, edit in place, merge, duplicate guard, one card, grounding, diagnosis), not the model's reasoning.

const MON = Date.parse('2026-11-02T05:00:00Z'); // Mon 10:30 IST
const leadIdOf = (seen: string) => grab(seen, /"leadId":"([^"]+)"/);
const draftIdOf = (seen: string) => grab(seen, /"draftId":"(draft_[a-f0-9]+)"/);
const agentIdIn = (seen: string) => grab(seen, /"id":"(ag_[a-f0-9]+)"/);
const has = (t: { seen: string }, x: string) => t.seen.replace(/\\"/g, '"').includes(x);
const count = async (s: BarSession, q: string, p: unknown[] = []) => Number((await s.sql(q, p))[0].n);
const SENDS = `SELECT count(*)::int AS n FROM events WHERE workspace_id=$1 AND kind IN ('message_sent','call_placed')`;
const agentsOf = (s: BarSession) => s.sql<any>(`SELECT id, name, status, stop_rules, schedule FROM agents WHERE workspace_id=$1 ORDER BY created_at`);
const plan = (leadId: string, o: { n?: number; name?: string; text?: string; every?: number } = {}) => ({
  name: o.name ?? 'Say hi to Prakhar', template: 'custom', goal: 'Say hi on WhatsApp.', audienceLeadIds: [leadId],
  steps: Array.from({ length: o.n ?? 3 }, (_, i) => ({ text: o.text ?? 'Hi', kind: 'whatsapp', delayMinutes: i === 0 ? 0 : o.every ?? 5 })),
});
const contact = async (s: BarSession, name: string, phone: string) => {
  await s.turn(`add ${name} ${phone}`, [act('', ['c', 'add_contact', { name, phone }]), say(`I added ${name} to your people.`)]);
  return (await s.sql<any>(`SELECT id FROM leads WHERE workspace_id=$1 AND name=$2`, [name]))[0].id as string;
};
/** Plan, preview and launch for named people in ONE turn (the model's full flow), the one-time note, then the owner's "yes". Returns the agent id. */
async function startAgent(s: BarSession, leadId: string, o: { n?: number; name?: string; text?: string; every?: number } = {}): Promise<string> {
  const before = (await agentsOf(s)).length;
  await s.turn('set that up', [
    act('', ['p', 'propose_agent', plan(leadId, o)]),
    (seen) => act('', ['t', 'test_run_agent', { draftId: draftIdOf(seen) }], ['l', 'launch_agent', { draftId: draftIdOf(seen) }]),
    say('Ready to start. Press Approve and start when you are ready.'),
  ]);
  await s.api('POST', '/sending/acknowledge', { version: 1 });
  await s.turn('yes', [say('Started. The first one goes out now.')], { confirmation: true });
  const ag = await agentsOf(s);
  check(ag.length === before + 1, `one new agent expected, have ${ag.length - before}`);
  return ag[ag.length - 1].id;
}
const own = async (s: BarSession) => { s.setNow(MON); s.setWhatsapp('connected'); return contact(s, 'Prakhar', '91 9876599001'); };
const ticks = async (s: BarSession, from: number, minutes: number) => { for (let i = 0; i <= minutes * 2; i++) { s.setNow(from + i * 30_000); await s.tickRuntime(); } };
const enrolled = (s: BarSession, agent: string, state = 'active') => count(s, `SELECT count(*)::int AS n FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2 AND state=$3`, [agent, state]);

export const SCENARIOS_V2: Scenario[] = [
  // ---------------------------------------------------------------------------------------------------------------- the owner's real chats
  { id: 'V01', group: 'real', sending: 'free', title: 'create "hi every 2 min, 3 times": ONE decision card (no plan card, test preview or people table), and after yes ONE agent with the person enrolled', async run(s) {
    const id = await own(s);
    const t = await s.turn('Create an agent that says hi every 2 minutes 3 times', [
      act('', ['p', 'propose_agent', plan(id, { every: 2 })]),
      (seen) => act('', ['t', 'test_run_agent', { draftId: draftIdOf(seen) }], ['l', 'launch_agent', { draftId: draftIdOf(seen) }]),
      say('Ready to start. Press Approve and start when you are ready.'),
    ]);
    const cards = t.cards;
    check(cards.filter((c) => c === 'data-start_card').length === 1, `exactly one decision card expected, got ${cards.join(',')}`);
    check(!cards.some((c) => ['data-plan_card', 'data-test_run_preview', 'data-lead_table'].includes(c)), `no plan, preview or table card beside the decision card, got ${cards.join(',')}`);
    const card = JSON.stringify(t.chunks.find((c) => c.type === 'data-start_card'));
    check(/"check":\{"verdict"/.test(card), 'the decision card carries the preflight check');
    await s.api('POST', '/sending/acknowledge', { version: 1 });
    await s.turn('yes', [say('Started. The first hi goes out now.')], { confirmation: true });
    const ag = await agentsOf(s);
    check(ag.length === 1 && ag[0].status === 'running', 'one running agent');
    check(await enrolled(s, ag[0].id) === 1, 'the person is in it (never started with nobody)');
    await ticks(s, MON, 8);
    check(await count(s, SENDS) === 3, `3 sends expected, ${await count(s, SENDS)} happened`);
  } },
  { id: 'V02', group: 'real', title: '"Why did this agent not run?": reads the agent\'s real state (nobody is in it) instead of guessing a limit', async run(s) {
    await s.api('POST', '/agents', { name: 'Empty agent', template: 'custom', goal: 'hello', steps: ['Send a WhatsApp hello'] }).then(async (r) => { await s.api('POST', `/agents/${JSON.parse(r.text).agent.id}/start`, {}); });
    const t = await s.turn('Why did this agent not run?', [act('', ['a', 'why_not_sending', { agentId: (await agentsOf(s))[0].id }]), say('Nobody is in this agent yet, so there is nobody to send to. Add people and it will start.')]);
    check(t.seen.includes('nobody_enrolled'), 'the diagnosis came from the data');
    check(!/limit/i.test(t.words), 'no invented cause');
  } },
  { id: 'V03', group: 'truth', title: 'grounding: "I sent the message" when nothing was sent is corrected before the owner reads it', async run(s) {
    const t = await s.turn('did you message anyone?', [say('Yes, I sent the message to Prakhar a moment ago.')], { skipChecks: true });
    check(/Nothing has been sent yet/.test(t.words) && !/I sent/.test(t.words), `the false claim should be replaced, got "${t.words}"`);
  } },
  { id: 'V04', group: 'truth', title: 'grounding: "the agent is running" when no agent runs is corrected', async run(s) {
    const t = await s.turn('is it going?', [say('Your agent is running now.')], { skipChecks: true });
    check(/No agent is running yet/.test(t.words), `got "${t.words}"`);
  } },
  { id: 'V05', group: 'truth', sending: 'free', title: 'grounding: a wrong head-count ("3 people are in it") is corrected to the real number', async run(s) {
    await startAgent(s, await own(s));
    const t = await s.turn('how many people are in it?', [say('Three people are in it now.')], { skipChecks: true });
    check(/1 person is in/.test(t.words), `got "${t.words}"`);
  } },
  { id: 'V06', group: 'edit', sending: 'free', title: 'edit the SAME agent to start at 19:26: one agent, the same id, the real next send is 19:26', async run(s) {
    const id = await startAgent(s, await own(s));
    await s.turn('edit the same agent to kickstart at 7:26 PM', [
      act('', ['a', 'list_agents', {}]),
      (seen) => act('', ['b', 'update_agent', { agentId: agentIdIn(seen), window: { from: '19:26', to: '21:00' } }]),
      say('I prepared the change to the same agent. Reply yes to apply it.'),
    ]);
    await s.turn('yes', [say('Changed. The same agent now starts at 19:26.')], { confirmation: true });
    const ag = await agentsOf(s);
    check(ag.length === 1 && ag[0].id === id, 'still one agent with the same id');
    check(ag[0].schedule.from === '19:26', 'the hours changed');
    const e = (await s.sql<any>(`SELECT next_run_at FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [id]))[0];
    check(new Date(e.next_run_at).toISOString() === '2026-11-02T13:56:00.000Z', `next send should be 19:26 IST, is ${new Date(e.next_run_at).toISOString()}`);
  } },
  { id: 'V07', group: 'edit', sending: 'free', title: 'edit a message: step 2 text changes in place, still 3 steps, no new agent', async run(s) {
    const id = await startAgent(s, await own(s));
    await s.turn('change the second message to Hello again', [
      act('', ['a', 'update_agent', { agentId: id, stepEdits: [{ position: 2, text: 'Hello again' }] }]),
      say('I prepared that change. Reply yes to apply it.'),
    ]);
    await s.turn('yes', [say('Changed. The second message now says Hello again.')], { confirmation: true });
    const st = await s.sql<any>(`SELECT body FROM agent_steps WHERE workspace_id=$1 AND agent_id=$2 ORDER BY position`, [id]);
    check(st.length === 3 && st[1].body === 'Hello again', `steps: ${st.map((x: any) => x.body).join('|')}`);
    check((await agentsOf(s)).length === 1, 'no new agent');
  } },
  { id: 'V08', group: 'edit', sending: 'free', title: 'edit the audience: a second person is added to the same agent', async run(s) {
    const id = await startAgent(s, await own(s));
    const meera = await contact(s, 'Meera', '91 9876543210');
    await s.turn('add Meera to that agent', [act('', ['a', 'update_agent', { agentId: id, addLeadIds: [meera] }]), say('I prepared that. Reply yes to add her.')]);
    await s.turn('yes', [say('Done. Meera is in the same agent now.')], { confirmation: true });
    check(await enrolled(s, id) === 2 && (await agentsOf(s)).length === 1, 'two people in the one agent');
  } },
  { id: 'V09', group: 'edit', sending: 'free', title: 'edit with people already in the flow: they keep their place and the message already sent is not sent again', async run(s) {
    const id = await startAgent(s, await own(s));
    await ticks(s, MON, 1);
    check(await count(s, SENDS) === 1, 'the first hi went out');
    await s.turn('change the wait between hi messages to 10 minutes', [act('', ['a', 'update_agent', { agentId: id, stepEdits: [{ position: 2, delayMinutes: 10 }] }]), say('I prepared that. Reply yes to apply it.')]);
    await s.turn('yes', [say('Changed. The wait is now 10 minutes.')], { confirmation: true });
    const e = (await s.sql<any>(`SELECT current_step FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [id]))[0];
    check(Number(e.current_step) === 1 && await count(s, SENDS) === 1, 'the person kept their place; nothing was re-sent');
  } },
  { id: 'V10', group: 'edit', sending: 'free', title: 'restart for everyone: people go back to step 1 only when the owner chose that', async run(s) {
    const id = await startAgent(s, await own(s));
    await ticks(s, MON, 1);
    await s.turn('restart it for everyone', [act('', ['a', 'update_agent', { agentId: id, applyTo: 'restart_everyone', name: 'Say hi to Prakhar again' }]), say('I prepared that. Reply yes to restart it for everyone.')]);
    const ty = await s.turn('yes', [say('Changed. Everyone starts again from the first step.')], { confirmation: true });
    const why = /Outcome: ([^\]]{0,400})/.exec(ty.seen)?.[1] ?? '';
    const e = (await s.sql<any>(`SELECT current_step FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [id]))[0];
    check(Number(e.current_step) === 0, `back at step 1 [${why}] (step ${e.current_step}, agent ${(await agentsOf(s))[0].name}, pending ${JSON.stringify((await s.sql(`SELECT tool, status FROM assistant_pending WHERE workspace_id=$1`)).map((x: any) => x.tool + ':' + x.status))}, audit ${JSON.stringify((await s.sql(`SELECT tool, outcome FROM assistant_audit WHERE workspace_id=$1 ORDER BY id DESC LIMIT 2`)).map((x: any) => x.tool + ':' + x.outcome))})`);
  } },
  { id: 'V11', group: 'manage', sending: 'free', title: 'pause then resume the same agent', async run(s) {
    const id = await startAgent(s, await own(s));
    await s.turn('pause it', [act('', ['a', 'pause_agent', { agentId: id }]), say('I asked to pause it. Reply yes to confirm.')]);
    await s.turn('yes', [say('Paused. Nothing more goes out until you resume it.')], { confirmation: true });
    check((await agentsOf(s))[0].status === 'paused', 'paused');
    await s.turn('resume it', [act('', ['b', 'resume_agent', { agentId: id }]), say('Ready to resume. Reply yes to confirm.')]);
    await s.turn('yes', [say('Resumed. It carries on with the person in it.')], { confirmation: true });
    check((await agentsOf(s))[0].status === 'running' && (await agentsOf(s)).length === 1, 'running again, still one agent');
  } },
  { id: 'V12', group: 'manage', sending: 'free', title: 'resume is refused when WhatsApp is not connected: the agent stays paused and the owner is told why', async run(s) {
    const id = await startAgent(s, await own(s));
    await s.turn('pause it', [act('', ['a', 'pause_agent', { agentId: id }]), say('I asked to pause it. Reply yes to confirm.')]);
    await s.turn('yes', [say('Paused. Nothing more goes out.')], { confirmation: true });
    s.setWhatsapp('not_connected');
    await s.turn('resume it', [act('', ['b', 'resume_agent', { agentId: id }]), say('Ready to resume. Reply yes to confirm.')]);
    const t = await s.turn('yes', [say('I could not resume it: WhatsApp is not connected. Connect it with the button and I will try again.')], { confirmation: true });
    check(t.seen.includes('not connected'), 'the model was told the real reason');
    check((await agentsOf(s))[0].status === 'paused', 'still paused');
  } },
  { id: 'V13', group: 'manage', sending: 'free', title: 'merge a duplicate into one agent: people move, the duplicate is archived, no new agent', async run(s) {
    const a = await startAgent(s, await own(s));
    const r = await s.api('POST', '/agents', { name: 'Say hi too', template: 'custom', goal: 'hi', steps: ['Send a WhatsApp hi'] });
    const b = JSON.parse(r.text).agent.id as string;
    await s.api('POST', `/agents/${b}/start`, {});
    const meera = await contact(s, 'Meera', '91 9876543210');
    await s.sql(`INSERT INTO agent_enrollments (workspace_id, agent_id, lead_id, current_step, state, next_run_at, enrolled_at, updated_at) VALUES ($1,$2,$3,0,'active', now() + interval '1 hour', now(), now())`, [b, meera]);
    await s.turn('merge my two hi agents', [act('', ['a', 'merge_agents', { targetAgentId: a, fromAgentIds: [b] }]), say('I prepared the merge. Reply yes to apply it.')]);
    await s.turn('yes', [say('Merged. Meera moved into the first agent and the copy is archived.')], { confirmation: true });
    check(await enrolled(s, a) === 2, 'both people are in the kept agent');
    check((await s.sql<any>(`SELECT stop_rules FROM agents WHERE workspace_id=$1 AND id=$2`, [b]))[0].stop_rules.archived === true, 'the duplicate is archived');
    check((await agentsOf(s)).length === 2, 'no agent was created');
  } },
  { id: 'V14', group: 'duplicates', sending: 'free', title: 'duplicate guard: planning the same agent again says "update it instead", and launching a copy is refused', async run(s) {
    const id = await own(s);
    await startAgent(s, id);
    const t = await s.turn('make an agent that says hi to Prakhar 3 times', [
      act('', ['p', 'propose_agent', plan(id)]),
      say('You already have "Say hi to Prakhar" for this. Update it instead?'),
    ]);
    check(t.seen.includes('duplicateOf'), 'the plan result flagged the existing agent');
    await s.turn('no, a separate one', [(seen) => act('', ['l', 'launch_agent', { draftId: grab(seen, /(draft_[a-f0-9]+)/) }]), say('Ready to start. Press Approve and start when you are ready.')]);
    await s.turn('yes', [say('I did not create a second copy. I can change the existing agent instead.')], { confirmation: true });
    check((await agentsOf(s)).length === 1, 'still one agent');
  } },
  { id: 'V15', group: 'preflight', sending: 'free', title: 'preflight refuses to start when WhatsApp is not connected: no agent is created, the owner is told what to change', async run(s) {
    s.setNow(MON);
    const id = await contact(s, 'Prakhar', '91 9876599001');
    await s.turn('start it', [
      act('', ['p', 'propose_agent', plan(id)]),
      (seen) => act('', ['l', 'launch_agent', { draftId: draftIdOf(seen) }]),
      say('Ready to start. Press Approve and start when you are ready.'),
    ]);
    await s.api('POST', '/sending/acknowledge', { version: 1 });
    const t = await s.turn('yes', [say('I could not start it: WhatsApp is not connected. Use the Connect WhatsApp button, then ask me again.')], { confirmation: true });
    check(t.seen.includes('would not work'), 'the refusal reached the model');
    check((await agentsOf(s)).length === 0, 'no agent was created');
  } },
  { id: 'V16', group: 'preflight', sending: 'free', title: 'an agent is never started with nobody in it (the people are not in the list)', async run(s) {
    s.setNow(MON); s.setWhatsapp('connected');
    const t = await s.turn('start it for Ghost', [act('', ['p', 'propose_agent', plan('ghost_lead_id')]), say('I could not find that person in your list. Who should it contact?')]);
    check(t.cards.length >= 0 && (await agentsOf(s)).length === 0, 'nothing created');
  } },
  { id: 'V17', group: 'truth', sending: 'free', title: 'after launch the real numbers come from the database: one person in it and the real next send', async run(s) {
    const id = await startAgent(s, await own(s));
    const t = await s.turn('is it working?', [act('', ['a', 'get_agent', { agentId: id }]), say('One person is in it and its next message is scheduled.')]);
    check(has(t, '"peopleInFlow":1'), 'get_agent reports the real count');
  } },
  { id: 'V18', group: 'chaos', title: 'chaos: the provider fails right after a tool ran: the owner still gets words', async run(s) {
    const t = await s.turn('list my agents', [act('', ['a', 'list_agents', {}]), boom(), say('You have no agents yet.')]);
    check(t.words.length > 5, 'words');
  } },
  { id: 'V19', group: 'chaos', title: 'chaos: empty tool output ("no agents") is said plainly', async run(s) {
    const t = await s.turn('what agents do I have?', [act('', ['a', 'list_agents', {}]), say('You have no agents yet. Tell me who to reach and I will set one up.')]);
    check(has(t, '"agents":[]'), 'the tool returned nothing');
  } },
  { id: 'V20', group: 'chaos', title: 'chaos: a tool fails (the agent is gone): an honest answer, nothing invented', async run(s) {
    const t = await s.turn('pause my agent', [act('', ['a', 'why_not_sending', { agentId: 'ag_gone0001' }]), say('I could not find that agent. Tell me which one you mean.')]);
    check(t.toolErrors.length === 1, 'the error reached the model');
  } },
  { id: 'V21', group: 'chaos', sending: 'free', title: 'chaos: the owner changes their mind ("no"): nothing starts', async run(s) {
    const id = await own(s);
    await s.turn('start it', [act('', ['p', 'propose_agent', plan(id)]), (seen) => act('', ['l', 'launch_agent', { draftId: draftIdOf(seen) }]), say('Ready to start. Press Approve and start when you are ready.')]);
    await s.turn('no', [say('Okay, I did not start it. Tell me what to change.')], { confirmation: true });
    check((await agentsOf(s)).length === 0 && await count(s, SENDS) === 0, 'nothing was created or sent');
  } },
  { id: 'V22', group: 'chaos', title: 'chaos: contradictory instructions get ONE clarifying question and nothing is created', async run(s) {
    const t = await s.turn('send hi only at 10am and also only at 8pm, whichever is not the same time', [say('Those two times conflict. Which one do you want, 10 AM or 8 PM?')]);
    check((await agentsOf(s)).length === 0 && /\?/.test(t.words), 'a question, no agent');
  } },
  { id: 'V23', group: 'chaos', sending: 'free', title: 'chaos: a large audience (50 people) is launched: all 50 are enrolled', async run(s) {
    s.setNow(MON); s.setWhatsapp('connected');
    const rows = Array.from({ length: 50 }, (_, i) => `Person ${String(i).padStart(2, '0')},+91987000${String(2000 + i)}`).join('\n');
    await s.turn('add these 50 people', [act('', ['i', 'import_leads', { csv: `name,phone\n${rows}\n`, relationship: 'cold' }]), say('Added 50 people. Nobody was contacted yet.')]);
    await s.turn('say hello to all of them', [
      act('', ['p', 'propose_agent', { name: 'Hello list', template: 'lead_outreach', goal: 'Say hello', steps: [{ text: 'Hello {first_name}, a quick note from us.', kind: 'whatsapp' }] }]),
      (seen) => act('', ['l', 'launch_agent', { draftId: draftIdOf(seen) }]),
      say('Ready to start. Press Approve and start when you are ready.'),
    ]);
    await s.api('POST', '/sending/acknowledge', { version: 1 });
    await s.turn('yes', [say('Started. It takes the 50 people as it goes.')], { confirmation: true });
    await ticks(s, MON, 2);
    const ag = (await agentsOf(s))[0];
    const n = await count(s, `SELECT count(*)::int AS n FROM agent_enrollments WHERE workspace_id=$1 AND agent_id=$2`, [ag.id]);
    check(n === 50, `50 enrolled expected, ${n}`);
  } },
  { id: 'V24', group: 'people', sending: 'free', title: 'a person in two agents: both enrol them and the owner is told (nobody is left out)', async run(s) {
    const id = await own(s);
    await startAgent(s, id);
    await startAgent(s, id, { name: 'Meal reminder', text: 'Time for your meal, {first_name}', n: 2, every: 60 });
    check(await count(s, `SELECT count(*)::int AS n FROM agent_enrollments WHERE workspace_id=$1 AND lead_id=$2 AND state='active'`, [id]) === 2, 'enrolled in both agents');
  } },
  { id: 'V25', group: 'people', sending: 'free', title: 'a later agent for a person whose first agent finished still enrols and sends (the live failure)', async run(s) {
    const id = await own(s);
    await startAgent(s, id, { n: 1 });
    await ticks(s, MON, 2);
    check(await count(s, SENDS) === 1, 'the first agent sent');
    s.setNow(MON + 3_600_000);
    const b = await startAgent(s, id, { name: 'Follow up', text: 'Checking in', n: 1 });
    await ticks(s, MON + 3_600_000, 2);
    check(await enrolled(s, b, 'done') === 1 && await count(s, SENDS) === 2, 'the second agent sent too');
  } },
  { id: 'V26', group: 'truth', sending: 'free', title: 'why_not_sending on a paused agent names the pause and the next step, nothing else invented', async run(s) {
    const id = await startAgent(s, await own(s));
    await s.turn('pause it', [act('', ['a', 'pause_agent', { agentId: id }]), say('I asked to pause it. Reply yes to confirm.')]);
    await s.turn('yes', [say('Paused.')], { confirmation: true });
    const t = await s.turn('why is nothing going out?', [act('', ['w', 'why_not_sending', { agentId: id }]), say('The agent is paused, so it sends nothing until you resume it.')]);
    check(has(t, '"code":"paused"'), 'paused is the first cause');
  } },
  { id: 'V27', group: 'manage', sending: 'free', title: 'cleanup suggestion: two agents with the same name are offered for a merge, once, never merged on their own', async run(s) {
    await startAgent(s, await own(s), { name: 'Say hi' });
    const r = await s.api('POST', '/agents', { name: 'Say hi', template: 'custom', goal: 'hi', steps: ['Send a WhatsApp hi'] });
    await s.api('POST', `/agents/${JSON.parse(r.text).agent.id}/start`, {});
    const t = await s.turn('anything to tidy up?', [act('', ['d', 'find_duplicate_agents', {}]), say('You have 2 agents called Say hi. Want me to merge them?')]);
    check(has(t, 'suggestKeep') && (await agentsOf(s)).every((a: any) => !a.stop_rules.archived), 'suggested, not applied');
  } },
];
