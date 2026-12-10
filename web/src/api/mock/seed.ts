import type {
  ActivityEvent, Agent, AgentTemplate, Approval, ChannelKind, Contact, ContactStatus, DaySummary, FeedItem, FlowNode, InboxThread, Member, MemoryItem, ThreadMessage, User, Workspace, WorkspaceSettings,
} from '../types';

export interface WorkspaceData {
  agents: Agent[]; contacts: Contact[]; threads: InboxThread[]; approvals: Approval[]; feed: FeedItem[];
  activity: Record<string, ActivityEvent[]>; settings: WorkspaceSettings; members: Member[]; memory: MemoryItem[]; daySummary: DaySummary;
}
export interface MockDb { user: User; workspaces: Workspace[]; data: Record<string, WorkspaceData>; seededAt: string }

export const DEMO_USER: User = { id: 'u_priya', name: 'Priya Sharma', email: 'priya@sharmacooling.example' };
export const DEMO_PASSWORD_HINT = 'Any email and password works in the demo.';

export const TEMPLATES: AgentTemplate[] = [
  { id: 'lead_outreach', name: 'Lead Outreach', description: 'Contacts new leads by WhatsApp, voice call and email until they book a meeting or opt out.', defaultSteps: ['When a new lead arrives, send a WhatsApp intro', 'If no reply in 2 days, place a voice call', 'If still no reply in 2 days, send an email', 'Repeat every 2 days until they agree to a meeting or opt out'] },
  { id: 'follow_up', name: 'Follow-up', description: 'Nudges people who asked for a quote or showed interest but went quiet.', defaultSteps: ['When a quote is sent, wait 2 days', 'If no reply, send a WhatsApp reminder', 'If no reply in 3 more days, ask the owner what to do'] },
  { id: 'responder', name: 'Responder', description: 'Answers people who write in, and asks you when it does not know.', defaultSteps: [] },
  { id: 'reminders', name: 'Reminders', description: 'Sends service and payment reminders to existing customers.', defaultSteps: ['Ten days before a service is due, send a WhatsApp reminder', 'If unpaid after the due date, send a polite payment reminder'] },
];

const FIRST = ['Rajesh', 'Anita', 'Vikram', 'Sunita', 'Amit', 'Neha', 'Sanjay', 'Pooja', 'Rohit', 'Meera', 'Arjun', 'Kavita', 'Manish', 'Deepa', 'Suresh', 'Ritu', 'Karan', 'Shweta', 'Ashok', 'Nisha', 'Gaurav', 'Preeti', 'Harish', 'Swati', 'Naveen', 'Anjali', 'Dinesh', 'Komal', 'Mohit', 'Rekha', 'Yash', 'Tanvi', 'Ajay', 'Divya', 'Pankaj', 'Sapna', 'Lalit', 'Bhavna', 'Tarun', 'Isha'];
const LAST = ['Gupta', 'Verma', 'Malhotra', 'Singh', 'Khanna', 'Kapoor', 'Mehta', 'Bansal', 'Arora', 'Chopra', 'Jain', 'Agarwal', 'Saxena', 'Bhatia', 'Tandon', 'Sethi'];
const BIZ = ['Gupta Sweets', 'Khanna Clinic', 'Arora Textiles', 'Bhatia Coaching Centre', 'Kapoor Dental', 'Mehta Offices', 'Jain Pharmacy', 'Bansal Restaurant', 'Chopra Salon', 'Tandon Hospital', 'Sethi Studios', 'Verma Logistics', 'Saxena Bakers', 'Singh Gym', 'Malhotra Dairy', 'Agarwal Hardware'];
const CITIES = ['Gurgaon', 'Noida', 'South Delhi', 'Faridabad', 'Ghaziabad', 'Dwarka', 'Rohini', 'Greater Noida'];
const SOURCES = ['Website enquiry form', 'Referral from Mr. Anand', 'Trade fair list, October', 'WhatsApp click-to-chat ad', 'Imported CSV, 12 Nov', 'Walk-in, showroom'];
const STATUSES: ContactStatus[] = ['new', 'new', 'contacted', 'contacted', 'contacted', 'replied', 'replied', 'meeting_booked', 'opted_out', 'customer'];

/** Fields every new agent starts with (the mock create paths and the seed share it). */
export function newAgentExtras(now: number): Pick<Agent, 'window' | 'stopRules' | 'createdAt' | 'daily' | 'meetingsThisWeek' | 'spend7dInr' | 'health'> {
  return { window: { days: 'every_day', from: '10:00', to: '18:00' }, stopRules: { booked: true, optedOut: true, replied: false }, createdAt: new Date(now).toISOString(), daily: { contacted: Array(14).fill(0), replied: Array(14).fill(0) }, meetingsThisWeek: 0, spend7dInr: 0, health: { score: 100, note: 'All channels fine' } };
}
const days = (now: number, d: number) => new Date(now - d * 86_400_000).toISOString();
const minsAgo = (now: number, m: number) => new Date(now - m * 60_000).toISOString();

function makeContacts(now: number, n: number, agents: Agent[], prefix: string): Contact[] {
  return Array.from({ length: n }, (_, i) => {
    const first = FIRST[i % FIRST.length]!;
    const last = LAST[(i * 7 + 3) % LAST.length]!;
    const status = STATUSES[(i * 3 + 1) % STATUSES.length]!;
    const agent = status === 'new' && i % 4 === 0 ? undefined : agents[i % Math.min(agents.length, 2)];
    return {
      id: `${prefix}c${i + 1}`,
      name: `${first} ${last}`,
      company: BIZ[(i * 5 + 2) % BIZ.length]!,
      phone: `+91 98${String(10000000 + ((i * 7919) % 89999999)).slice(0, 8)}`,
      email: `${first.toLowerCase()}.${last.toLowerCase()}@${BIZ[(i * 5 + 2) % BIZ.length]!.toLowerCase().replace(/[^a-z]/g, '')}.example`,
      city: CITIES[i % CITIES.length]!,
      source: SOURCES[i % SOURCES.length]!,
      addedAt: minsAgo(now, 60 * 24 * (3 + (i * 2) % 40)),
      status,
      agentId: agent?.id,
      agentName: agent?.name,
      lastTouchAt: status === 'new' ? undefined : minsAgo(now, 30 + ((i * 97) % 3000)),
    };
  });
}

function flowFor(kind: Agent['template'], counts: number[], owner: number[]): FlowNode[] {
  const defs: Record<Agent['template'], [string, FlowNode['kind']][]> = {
    lead_outreach: [['New lead arrives', 'trigger'], ['WhatsApp intro', 'message'], ['Voice call', 'call'], ['Email', 'message'], ['Wait 2 days', 'wait'], ['Meeting booked', 'end']],
    follow_up: [['Quote sent', 'trigger'], ['Wait 2 days', 'wait'], ['WhatsApp reminder', 'message'], ['Ask the owner', 'condition'], ['Won or closed', 'end']],
    reminders: [['Service due soon', 'trigger'], ['WhatsApp reminder', 'message'], ['Payment reminder', 'message'], ['Done', 'end']],
    custom: [['Start', 'trigger'], ['Do the work', 'message'], ['Done', 'end']],
    responder: [],
  };
  return defs[kind].map(([label, k], i) => ({ id: `n${i + 1}`, label, kind: k, count: counts[i] ?? 0, needsOwner: owner[i] ?? 0 }));
}

function makeThreads(now: number, contacts: Contact[], prefix: string): InboxThread[] {
  const scripts: { ci: number; channel: ChannelKind; msgs: [ThreadMessage['by'], string][]; owner?: boolean; unread?: number; ago: number }[] = [
    { ci: 0, channel: 'whatsapp', ago: 12, owner: true, unread: 2, msgs: [['agent', 'Hi Rajesh, this is Sharma Cooling. We saw your enquiry about a 1.5 ton split AC for your Gurgaon office. Can I share our current prices?'], ['contact', 'Yes please. Can you send a quote for 3 units, installation included?'], ['contact', 'We need it before the 15th.']] },
    { ci: 1, channel: 'email', ago: 95, unread: 1, msgs: [['agent', 'Subject: Annual maintenance for your clinic ACs\n\nHello Anita, your two cassette units are due for service. We can visit this week.'], ['contact', 'Please send the maintenance plan and the yearly price.']], owner: true },
    { ci: 2, channel: 'call', ago: 180, msgs: [['agent', 'Call placed by the outreach agent']] },
    { ci: 3, channel: 'whatsapp', ago: 240, msgs: [['agent', 'Hello Sunita, thanks for visiting our showroom. Would a call tomorrow at 11 am work to discuss your 2 ton inverter AC?'], ['contact', 'Tomorrow 11 is fine.'], ['agent', 'Booked. You will get a calendar link shortly.']] },
    { ci: 4, channel: 'whatsapp', ago: 600, msgs: [['agent', 'Hi Amit, did you get a chance to look at the quote for the window AC?'], ['contact', 'Stop messaging me.']], unread: 0 },
    { ci: 5, channel: 'email', ago: 1400, msgs: [['agent', 'Subject: Summer offer on 5 star ACs\n\nHi Neha, we have a 10 percent offer this month on 5 star split units.'], ['contact', 'Thanks, I will check with my husband and get back.']] },
    { ci: 6, channel: 'whatsapp', ago: 2000, msgs: [['agent', 'Hi Sanjay, following up on the service request for your dairy cold room.'], ['contact', 'Technician can come Saturday morning?']], owner: true, unread: 1 },
    { ci: 7, channel: 'call', ago: 2600, msgs: [['agent', 'Call placed by the outreach agent']] },
    { ci: 8, channel: 'whatsapp', ago: 3100, msgs: [['agent', 'Hello Rohit, thank you for your enquiry. Are you looking for a new unit or a repair?'], ['contact', 'New unit for the gym floor, about 1000 sq ft.']] },
    { ci: 9, channel: 'email', ago: 4200, msgs: [['agent', 'Subject: Your site visit\n\nHi Meera, confirming the site visit on Thursday at 4 pm.'], ['contact', 'Confirmed, see you then.']] },
  ];
  return scripts.map((s, i) => {
    const c = contacts[s.ci]!;
    const base = now - s.ago * 60_000;
    const messages: ThreadMessage[] = s.msgs.map(([by, text], j) => ({
      id: `${prefix}m${i}_${j}`, direction: by === 'contact' ? 'in' : 'out', by, channel: s.channel, text, at: new Date(base - (s.msgs.length - j) * 7 * 60_000).toISOString(),
    }));
    if (s.channel === 'call') {
      messages[0] = {
        ...messages[0]!, text: 'Voice call, 2 minutes 14 seconds',
        call: { durationSec: 134, outcome: s.ci === 2 ? 'Interested, wants a callback' : 'Asked for a site visit', lines: [
          { who: 'agent', text: `Hello, is this ${c.name.split(' ')[0]}? I am calling from Sharma Cooling about your air conditioner enquiry.` },
          { who: 'contact', text: 'Yes, speaking. Go ahead.' },
          { who: 'agent', text: 'We have a few models in stock and can install within three days. Would a site visit this week help?' },
          { who: 'contact', text: 'Yes, send someone on Friday afternoon.' },
        ] },
      };
    }
    const last = messages[messages.length - 1]!;
    return { id: `${prefix}t${i + 1}`, contactId: c.id, contactName: c.name, company: c.company, channel: s.channel, lastMessageAt: last.at, preview: last.text.replace(/^Subject: /, '').split('\n')[0]!, handler: s.owner ? 'owner' : 'ai', needsOwner: !!s.owner, unread: s.unread ?? 0, agentName: c.agentName ?? 'Lead Outreach', messages };
  });
}

function makeApprovals(now: number, contacts: Contact[], agents: Agent[], prefix: string): Approval[] {
  const a = agents[0]!, f = agents[1] ?? a;
  return [
    { id: `${prefix}ap1`, agentId: f.id, agentName: f.name, contactId: contacts[0]!.id, contactName: contacts[0]!.name, channel: 'whatsapp', body: 'Hi Rajesh, here is the quote for 3 Voltas 1.5 ton 5 star split ACs with installation: Rs 1,38,000 including GST. We can install by the 14th. Shall I book the slot?', why: 'He asked for a quote and a date. The price comes from your price list, v3.', createdAt: minsAgo(now, 9), status: 'pending' },
    { id: `${prefix}ap2`, agentId: f.id, contactId: contacts[1]!.id, contactName: contacts[1]!.name, agentName: f.name, channel: 'email', subject: 'Your annual maintenance plan', body: 'Hello Anita,\n\nThank you for asking. Our yearly plan for two cassette units is Rs 9,600 and includes four visits and free gas top-up.\n\nWould you like us to start from next month?\n\nRegards,\nSharma Cooling', why: 'She asked for the plan and the yearly price.', createdAt: minsAgo(now, 41), status: 'pending' },
    { id: `${prefix}ap3`, agentId: a.id, contactId: contacts[6]!.id, contactName: contacts[6]!.name, agentName: a.name, channel: 'whatsapp', body: 'Hi Sanjay, a technician can visit on Saturday between 9 and 11 am. Please confirm and share your cold room address.', why: 'He asked if Saturday morning is possible. The calendar shows a free technician.', createdAt: minsAgo(now, 75), status: 'pending' },
    { id: `${prefix}ap4`, agentId: a.id, contactId: contacts[8]!.id, contactName: contacts[8]!.name, agentName: a.name, channel: 'whatsapp', body: 'Hi Rohit, for about 1000 sq ft we suggest two 2 ton cassette units. May I call you today at 5 pm to discuss options?', why: 'He described the gym floor size. This is the first reply after his answer.', createdAt: minsAgo(now, 130), status: 'pending' },
    { id: `${prefix}ap5`, agentId: a.id, contactId: contacts[3]!.id, contactName: contacts[3]!.name, agentName: a.name, channel: 'whatsapp', body: 'Booked. You will get a calendar link shortly.', why: 'Meeting confirmation.', createdAt: minsAgo(now, 260), status: 'approved' },
  ];
}

export function buildWorkspaceData(now: number, kind: 'main' | 'distributor'): WorkspaceData {
  const p = kind === 'main' ? 'a_' : 'b_';
  const main = kind === 'main';
  const agents: Agent[] = [
    {
      id: `${p}ag1`, name: main ? 'Lead Outreach' : 'Dealer Outreach', template: 'lead_outreach', status: 'running', autonomy: 'asks_first',
      goal: main ? 'Book site visits with new AC enquiries in Delhi NCR.' : 'Get new dealers to place a trial order.', schedule: 'Every day, 10 am to 6 pm IST', channels: ['whatsapp', 'call', 'email'], allowedTools: ['Send WhatsApp', 'Place voice call', 'Send email', 'Read contacts'],
      budget: { usedInr: 640, limitInr: 1500, period: 'day' }, today: { contacted: 21, replied: 3, meetings: 1 },
      steps: [{ id: 's1', text: 'When a new lead arrives, send a WhatsApp intro', kind: 'whatsapp', timing: 'Day 1' }, { id: 's2', text: 'If no reply in 2 days, place a voice call', kind: 'voice', timing: 'Day 3' }, { id: 's3', text: 'If still no reply in 2 days, send an email', kind: 'email', timing: 'Day 5' }, { id: 's4', text: 'Repeat every 2 days until they agree to a meeting or opt out', kind: 'wait', timing: 'Every 2 days' }],
            flow: flowFor('lead_outreach', [12, 38, 17, 9, 22, 4], [0, 1, 0, 0, 0, 0]),
      window: { days: 'every_day', from: '10:00', to: '18:00' }, stopRules: { booked: true, optedOut: true, replied: false }, createdAt: days(now, 22), daily: { contacted: [18, 22, 19, 27, 31, 24, 20, 26, 29, 33, 28, 25, 30, 21], replied: [2, 3, 2, 5, 6, 4, 3, 4, 6, 7, 5, 4, 6, 3] }, meetingsThisWeek: 5, spend7dInr: 1840, health: { score: 96, note: 'All channels fine' },
    },
    {
      id: `${p}ag2`, name: main ? 'Quote Follow-up' : 'Order Follow-up', template: 'follow_up', status: 'running', autonomy: 'asks_first',
      goal: 'Nudge people who received a quote and went quiet.', schedule: 'Every day, 11 am to 5 pm IST', channels: ['whatsapp'], allowedTools: ['Send WhatsApp', 'Read contacts'],
      budget: { usedInr: 120, limitInr: 500, period: 'day' }, today: { contacted: 6, replied: 2, meetings: 0 },
      steps: [{ id: 's1', text: 'When a quote is sent, wait 2 days', kind: 'wait', timing: 'Day 1' }, { id: 's2', text: 'If no reply, send a WhatsApp reminder', kind: 'whatsapp', timing: 'Day 3' }, { id: 's3', text: 'If no reply in 3 more days, ask me what to do', kind: 'wait', timing: 'Day 6' }],
            flow: flowFor('follow_up', [14, 9, 6, 2, 3], [0, 0, 0, 2, 0]),
      window: { days: 'every_day', from: '11:00', to: '17:00' }, stopRules: { booked: true, optedOut: true, replied: true }, createdAt: days(now, 15), daily: { contacted: [8, 9, 7, 10, 12, 9, 8, 11, 10, 13, 9, 8, 11, 6], replied: [1, 2, 1, 2, 3, 2, 1, 2, 2, 3, 2, 1, 3, 2] }, meetingsThisWeek: 3, spend7dInr: 420, health: { score: 58, note: 'WhatsApp messages failed 3 times yesterday' },
    },
    {
      id: `${p}ag3`, name: 'Service Reminders', template: 'reminders', status: 'paused', autonomy: 'acts_alone',
      goal: 'Remind customers when their AC service is due.', schedule: 'Every Monday, 9 am IST', channels: ['whatsapp'], allowedTools: ['Send WhatsApp', 'Read contacts'],
      budget: { usedInr: 0, limitInr: 300, period: 'day' }, today: { contacted: 0, replied: 0, meetings: 0 },
      steps: [{ id: 's1', text: 'Ten days before a service is due, send a WhatsApp reminder', kind: 'whatsapp', timing: '10 days before' }, { id: 's2', text: 'If unpaid after the due date, send a polite payment reminder', kind: 'whatsapp', timing: 'After the due date' }],
            flow: flowFor('reminders', [0, 0, 0, 0], [0, 0, 0, 0]),
      window: { days: 'monday', from: '09:00', to: '09:00' }, stopRules: { booked: false, optedOut: true, replied: false }, createdAt: days(now, 40), daily: { contacted: [0, 0, 0, 0, 0, 0, 14, 0, 0, 0, 0, 0, 0, 0], replied: [0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0] }, meetingsThisWeek: 0, spend7dInr: 0, health: { score: 100, note: 'All channels fine' },
    },
  ];
  const contacts = makeContacts(now, main ? 40 : 14, agents, p);
  const threads = makeThreads(now, contacts, p);
  const approvals = makeApprovals(now, contacts, agents, p);
  const pending = approvals.filter((a) => a.status === 'pending');
  const feed: FeedItem[] = [
    { id: `${p}f1`, kind: 'needs_you', at: minsAgo(now, 9), agentId: agents[1]!.id, agentName: agents[1]!.name, text: `${contacts[0]!.name} asked for a quote. Approve this reply?`, detail: pending[0]!.body, approvalId: pending[0]!.id, status: 'open' },
    { id: `${p}f2`, kind: 'needs_you', at: minsAgo(now, 41), agentId: agents[1]!.id, agentName: agents[1]!.name, text: `${contacts[1]!.name} asked for the yearly maintenance price. Approve this email?`, detail: pending[1]!.body, approvalId: pending[1]!.id, status: 'open' },
    { id: `${p}f3`, kind: 'needs_you', at: minsAgo(now, 75), agentId: agents[0]!.id, agentName: agents[0]!.name, text: `${contacts[6]!.name} wants a technician on Saturday. Approve this reply?`, detail: pending[2]!.body, approvalId: pending[2]!.id, status: 'open' },
    { id: `${p}f4`, kind: 'activity', at: minsAgo(now, 160), agentId: agents[0]!.id, agentName: agents[0]!.name, text: 'Lead Outreach sent 21 messages, 3 replied', stats: { replies: 3 } },
    { id: `${p}f5`, kind: 'milestone', at: minsAgo(now, 250), agentId: agents[0]!.id, agentName: agents[0]!.name, text: `${contacts[3]!.name} booked a call for tomorrow at 11 am`, stats: { meetings: 1 } },
    { id: `${p}f6`, kind: 'activity', at: minsAgo(now, 420), agentId: agents[0]!.id, agentName: agents[0]!.name, text: 'Lead Outreach placed 6 voice calls, 4 were answered', stats: { calls: 6 } },
    { id: `${p}f7`, kind: 'activity', at: minsAgo(now, 600), agentId: agents[1]!.id, agentName: agents[1]!.name, text: 'Quote Follow-up reminded 6 people about their quotes, 2 replied' },
    { id: `${p}f8`, kind: 'activity', at: minsAgo(now, 1500), agentId: agents[0]!.id, agentName: agents[0]!.name, text: `Lead Outreach moved ${contacts[4]!.name} to opted out after he asked to stop` },
  ];
  const activity: Record<string, ActivityEvent[]> = {};
  const feedRows: [number, ChannelKind, number, string, string, string][] = [
    [20, 'whatsapp', 10, 'Sent a WhatsApp intro to {n}', 'Delivered', 'She is a new lead from the website form and the first step says to send a WhatsApp intro.'],
    [95, 'call', 11, 'Placed a voice call to {n}', 'No answer', 'There was no reply to the WhatsApp message after 2 days, so the next step is a call.'],
    [150, 'whatsapp', 12, 'Sent a follow-up to {n}', 'Replied', 'He asked about 1.5 ton split AC pricing. The sequence stopped and the reply went to you in Nimbus.'],
    [210, 'whatsapp', 0, 'Asked you to approve a reply to {n}', 'Waiting for you', 'This agent asks first, and the reply contains a price.'],
    [260, 'call', 3, 'Called {n}', 'Meeting booked', 'She agreed to a site visit. It is on your calendar.'],
    [330, 'email', 13, 'Sent an intro email to {n}', 'Opened', 'Day 5 of the sequence. Email comes after the WhatsApp message and the call.'],
    [420, 'call', 8, 'Called {n}', 'Asked to call back', 'He asked for Friday, so the next step moved to Friday at 11 am.'],
    [1400, 'whatsapp', 4, 'Stopped contacting {n}', 'Opted out', 'He wrote "stop messaging me", which counts as opting out. He was removed from every step.'],
    [1500, 'email', 5, 'Sent an intro email to {n}', 'Bounced', 'The address does not exist. The email was removed and the phone number was kept.'],
    [2900, 'call', 6, 'Called {n}', 'Voicemail', 'No message was left. The plan tries again in 2 days.'],
  ];
  for (const ag of agents) {
    activity[ag.id] = feedRows.map(([m, channel, ci, action, result, why], i) => ({ id: `${ag.id}_e${i + 1}`, agentId: ag.id, at: minsAgo(now, m), text: action.replace('{n}', contacts[ci]!.name), why, contactName: contacts[ci]!.name, channel, result }));
  }
  const settings: WorkspaceSettings = {
    channels: {
      whatsapp: { connected: true, label: 'WhatsApp Business', detail: '+91 98765 43210' },
      email: { connected: false, label: 'Email sender' },
      voice: { connected: false, label: 'Voice agent' },
    },
    integrations: [{ id: 'gcal', name: 'Google Calendar', connected: true, keyHint: 'priya@sharmacooling.example' }, { id: 'sheets', name: 'Google Sheets', connected: false }, { id: 'cal', name: 'Booking link', connected: false }],
    playbook: main ? 'We sell and service split, cassette and window ACs across Delhi NCR. Always quote GST inclusive. Installation within 3 days. Never promise discounts above 10 percent.' : 'We distribute commercial refrigeration parts to dealers in North India. Minimum trial order is Rs 25,000.',
    billing: { plan: 'Trial', note: 'Billing arrives later. Everything is free while we test.' },
    paused: false,
  };
  const members: Member[] = [
    { id: DEMO_USER.id, name: DEMO_USER.name, email: DEMO_USER.email, role: 'owner', lastActive: minsAgo(now, 1) },
    { id: 'u_ravi', name: 'Ravi Sharma', email: 'ravi@sharmacooling.example', role: 'admin', lastActive: minsAgo(now, 300) },
    { id: 'u_kiran', name: 'Kiran Das', email: 'kiran@sharmacooling.example', role: 'member', lastActive: minsAgo(now, 2800) },
  ];
  const memory: MemoryItem[] = main ? [
    { id: `${p}mem1`, group: 'business', text: 'HVAC dealer in Delhi NCR. Quotes need your OK before they go out.', source: 'You said so, 12 Nov' },
    { id: `${p}mem2`, group: 'preferences', text: 'Short, friendly messages. Never call before 10 am.', source: 'You said so, 14 Nov' },
    { id: `${p}mem3`, group: 'preferences', text: 'Send the daily summary at 6 pm.', source: 'You said so, 18 Nov' },
    { id: `${p}mem4`, group: 'people', text: `${contacts[0]!.name} prefers WhatsApp in the evening.`, source: 'You said so, 20 Nov' },
    { id: `${p}mem5`, group: 'people', text: 'You asked me to keep an eye on Rao Hospitality.', source: 'You said so, 22 Nov' },
  ] : [
    { id: `${p}mem1`, group: 'business', text: 'Refrigeration parts distributor for dealers in North India.', source: 'You said so, 10 Nov' },
    { id: `${p}mem2`, group: 'preferences', text: 'Keep messages formal and short.', source: 'You said so, 11 Nov' },
  ];
  const daySummary: DaySummary = {
    label: 'Yesterday', headline: '14 calls went out, 3 replied, 1 meeting booked',
    detail: `${agents[0]!.name} called 14 people and sent 22 WhatsApp messages. ${agents[1]!.name} drafted 2 quotes. You approved 5 messages and all 5 were sent.`,
  };
  return { agents, contacts, threads, approvals, feed, activity, settings, members, memory, daySummary };
}

export function buildDb(now = Date.now()): MockDb {
  return {
    user: DEMO_USER,
    workspaces: [
      { id: 'ws_sharma', name: 'Sharma Cooling', city: 'Delhi NCR', plan: 'Trial', business: 'AC sales and service' },
      { id: 'ws_verma', name: 'Verma Distributors', city: 'Delhi NCR', plan: 'Trial', business: 'Refrigeration parts distributor' },
    ],
    data: { ws_sharma: buildWorkspaceData(now, 'main'), ws_verma: buildWorkspaceData(now, 'distributor') },
    seededAt: new Date(now).toISOString(),
  };
}
