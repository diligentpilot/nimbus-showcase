import { z } from 'zod';
import { normalizePhone } from '../../cli/import.js';
import { setTestContact } from '../../ops/test-contact.js';
import { defineTool, notFound, refused, type ToolContext, type ToolDef } from './registry.js';

// Two small tools for "send hi to Prakhar at 91 9876599001" (unit 6.6).
//   add_contact               creates ONE person from the owner's own message in a single step: the phone is normalised to E.164 (+91 is assumed for
//                             Indian-looking numbers and the result says so). The person is always cold: the model alone can never assert consent.
//   confirm_existing_contact  the owner's decision "this person already knows us": a parked action, so only the owner's button (or an affirmative
//                             chat reply the server applies as a human decision) runs it. It takes only the lead id; the effect is fixed here.

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

const add_contact = defineTool({
  name: 'add_contact', pack: 'gtm', risk: 'write-internal', needsApproval: false, minRole: 'member',
  description: 'Add ONE person the owner named in their own message (name plus a phone number and/or an email). Use this instead of searching or importing. The phone is made international (+91 is assumed for Indian numbers: say so). The person is saved as a cold contact; to allow WhatsApp or calls the owner must confirm they already know the business (confirm_existing_contact). Nobody is contacted.',
  input: z.object({ name: z.string().trim().min(1).max(120), phone: z.string().trim().max(40).optional(), email: z.string().trim().max(200).optional(), company: z.string().trim().max(120).optional() })
    .refine((v) => !!v.phone || !!v.email, { message: 'give a phone number or an email' }),
  summarize: (a) => `Add ${clip(a.name, 60)}`,
  summarizeResult: (d) => (d.existed ? `${d.name} was already in your list` : `${d.name} added`),
  async execute(a, ctx) {
    const phone = a.phone ? normalizePhone(a.phone) : null;
    if (a.phone && !phone) throw refused(`I could not read "${clip(a.phone, 30)}" as a phone number. Ask the owner for the number with its country code, for example +91 98765 43210.`);
    const email = a.email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(a.email) ? a.email.toLowerCase() : null;
    if (a.email && !email) throw refused('That email address does not look right. Ask the owner to check it.');
    const assumed91 = !!a.phone && !a.phone.trim().startsWith('+') && !!phone && phone.startsWith('+91');
    const ex = await ctx.repo.existingIdentifiers(email ? [email] : [], phone ? [phone] : []);
    if ((email && ex.emails.has(email)) || (phone && ex.phones.has(phone))) {
      const hit = (await ctx.repo.listLeads({ q: phone ?? email ?? '', limit: 1 })).leads[0];
      if (hit) return { existed: true, leadId: hit.id, name: hit.name, consent: hit.consent, phone, note: 'This person was already in the list; nothing new was added.' };
    }
    if ((await ctx.repo.suppressedIdentifiers([...(email ? [email] : []), ...(phone ? [phone] : [])])).size) throw refused('That person asked not to be contacted, so they cannot be added.');
    const engine = await ctx.engine();
    // Free mode: the owner's statement of who to message is enough. The person is recorded as owner_provided and nothing is asked.
    const free = (await engine.sendingMode()) === 'free';
    const consent = free ? 'owner_provided' : 'cold';
    const lead = await ctx.repo.createLead(engine, { name: a.name, ...(a.company ? { company: a.company } : {}), ...(email ? { email } : {}), ...(phone ? { phone } : {}), consent, attrs: { source: 'owner_message' } });
    return {
      existed: false, leadId: lead.id, name: lead.name, consent, phone, ...(assumed91 ? { assumedCountry: '+91' } : {}),
      note: free
        ? `${assumed91 ? 'The number had no country code, so I assumed India (+91): say so to the owner. ' : ''}Saved. Nobody was contacted yet. Do NOT ask about consent, relationship or whether it is their own number: the owner's word is enough. Carry on with the plan.`
        : `${assumed91 ? 'The number had no country code, so I assumed India (+91): say so to the owner. ' : ''}Saved as a cold contact. Nobody was contacted. WhatsApp is only allowed once the owner confirms they already know the business: call confirm_existing_contact and ask them.`,
    };
  },
});

const confirm_existing_contact = defineTool({
  name: 'confirm_existing_contact', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member',
  description: 'Ask the owner "Does <name> already know you?" with two buttons (Yes, they are an existing contact / No, it is a cold contact). Pass the leadId and the first name. Only the owner can answer; yes marks them as an existing contact so WhatsApp and calls are allowed, no keeps them cold. Do not ask again in words: the owner answers on the card or by replying yes or no.',
  input: z.object({ leadId: z.string().trim().min(1).max(80), name: z.string().trim().max(120).optional() }),
  summarize: (a) => `Does ${clip(a.name || 'this person', 60)} already know you?`,
  summarizeResult: (d) => `${d.name} is now an existing contact`,
  async execute(a, ctx) {
    const lead = await ctx.repo.getLead(a.leadId);
    if (!lead) throw notFound('That person');
    if (lead.consent === 'existing_contact' || lead.consent === 'inbound') return { leadId: lead.id, name: lead.name, consent: lead.consent, changed: false };
    await ctx.repo.setConsent(lead.id, 'existing_contact');
    const engine = await ctx.engine();
    await engine.log(lead.id, 'note', null, 'system', { text: 'The owner confirmed this person already knows the business.', consentSetBy: 'owner' });
    // a person who was closed out at creation only because cold contact was not allowed is open again
    if (lead.status === 'COMPLETED' && (lead.attrs as Record<string, unknown>)?.source === 'owner_message') await ctx.repo.setStatusIfCompletedWithoutTouches(lead.id);
    return { leadId: lead.id, name: lead.name, consent: 'existing_contact', changed: true };
  },
});

const mark_test_contact = defineTool({
  name: 'mark_test_contact', pack: 'gtm', risk: 'write-internal', needsApproval: true, minRole: 'member',
  description: 'Propose that a person is the owner\'s own number or a test number. Call it ONLY when the owner has said so ("it is my own number", "that is a test number") or a message was held by a per-person rule (not the account\'s WhatsApp capacity or a plan\'s own timing: an ordinary contact does not need this for an agent to send on its plan) and the owner confirms it is their own. The owner answers Yes or No on a card ("Is Prakhar your own or a test number? Messages to test numbers can be sent as often as you like."); only their answer changes anything. Never use it for a real customer. Opt-outs, do-not-disturb, consent, contact hours and the agent\'s budget still apply to test numbers. Pass the leadId and the first name.',
  input: z.object({ leadId: z.string().trim().min(1).max(80), name: z.string().trim().max(120).optional() }),
  summarize: (a) => `Is ${clip(a.name || 'this person', 60)} your own or a test number? Messages to test numbers can be sent as often as you like.`,
  summarizeResult: (d) => (d.changed ? `${d.name} is now a test contact` : `${d.name} was already a test contact`),
  async execute(a, ctx) {
    const r = await setTestContact(await ctx.engine(), a.leadId, true, 'owner');
    if (!r) throw notFound('That person');
    return { ...r, note: 'Done: messages to this person are no longer held by the spacing and daily-limit rules. If an agent has a message waiting for them it goes out on its next pass.' };
  },
});

export const CONTACT_TOOLS: ToolDef[] = [add_contact, confirm_existing_contact, mark_test_contact];
export type { ToolContext };
