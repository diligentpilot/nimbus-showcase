import type { Engine } from '../engine.js';

// The test-contact flag (leads.attrs.test_contact === true): "this is the owner's own number or a test number". The policy gate then skips
// the same-channel spacing and the daily/total touch caps for that person ONLY (see isTestContact in policy.ts). Because it lifts safety
// spacing, it is only ever set by a HUMAN decision: the People drawer toggle, or the owner's Yes on Nimbus's mark_test_contact card.
// Engine.createLead drops the key from any imported or model-supplied attrs, so CSV columns, webhook payloads and model text cannot set it.

export interface TestContactResult { leadId: string; name: string; testContact: boolean; changed: boolean; /** Agent messages that were held by a rule and are now due again. */ retried: number }

/** Sets or clears the flag. Logs a note on the person's timeline. Returns null when the person does not exist in this workspace. */
export async function setTestContact(engine: Engine, leadId: string, on: boolean, by: 'owner' | 'drawer' = 'owner'): Promise<TestContactResult | null> {
  const lead = await engine.getLead(leadId);
  if (!lead) return null;
  const was = lead.attrs?.test_contact === true;
  if (was === on) return { leadId, name: lead.name, testContact: on, changed: false, retried: 0 };
  await engine.sdb.query(
    on
      ? `UPDATE leads SET attrs = attrs || '{"test_contact":true}'::jsonb WHERE workspace_id=$WS AND id=$1`
      : `UPDATE leads SET attrs = attrs - 'test_contact' WHERE workspace_id=$WS AND id=$1`,
    [leadId],
  );
  await engine.log(leadId, 'note', null, 'system', {
    text: on ? 'Marked as a test contact (the owner\'s own or a test number): messages can go out as often as the owner likes.' : 'No longer a test contact: the normal sending rules apply again.',
    testContactSetBy: by, testContact: on,
  });
  // The owner's own or a test number already knows the business: a cold flag on it would only block WhatsApp for no reason, so the same decision confirms consent.
  if (on && lead.consent === 'cold') {
    await engine.sdb.query(`UPDATE leads SET consent='existing_contact' WHERE workspace_id=$WS AND id=$1 AND consent='cold'`, [leadId]);
    await engine.sdb.query(
      `UPDATE leads SET status='NEW' WHERE workspace_id=$WS AND id=$1 AND status='COMPLETED' AND attrs->>'source'='owner_message'
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=leads.id AND e.kind IN ('message_sent','call_placed'))`, [leadId]);
    await engine.log(leadId, 'note', null, 'system', { text: 'The owner said this is their own or a test number, so they already know the business.', consentSetBy: 'owner' });
  }
  // a message an agent was holding for this person (a spacing or daily-limit rule pushed it to later) is tried again now; the gate re-checks it
  let retried = 0;
  if (on) {
    const now = engine.now().toISOString();
    retried = (await engine.sdb.query(
      `UPDATE agent_enrollments n SET next_run_at=$2::timestamptz, updated_at=$2::timestamptz
        WHERE n.workspace_id=$WS AND n.lead_id=$1 AND n.state='active' AND n.pending_approval_id IS NULL AND n.next_run_at > $2::timestamptz
          AND EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=$WS AND e.lead_id=n.lead_id AND e.kind='policy_block' AND e.payload->>'agentId'=n.agent_id AND e.ts >= coalesce(n.last_step_at, n.enrolled_at))
        RETURNING n.lead_id`, [leadId, now])).length;
  }
  return { leadId, name: lead.name, testContact: on, changed: true, retried };
}
