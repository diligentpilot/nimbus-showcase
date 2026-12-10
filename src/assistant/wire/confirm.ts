// Conversational confirmations (units 6.6, 6.8). When exactly one owner action is waiting (a parked Nimbus action or a queued message) and the owner's
// whole message plainly says yes or no, the SERVER applies it as the human decision on that item (the same decision path as the card button,
// audit source 'chat_confirmation'), before the model runs. The model never sees a way to approve anything: this runs on the authenticated owner's
// own words only. Anything ambiguous (a question, a negation next to an approval, a request to change something else) is NOT applied: the owner is
// asked with buttons instead.

const AFFIRM = new Set(['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'go ahead', 'looks right', 'create it', 'start it', 'do it', 'approve', 'approved', 'go', 'move forward', 'lets go', 'let us go', 'yes please', 'sounds good']);
const NEGATE = new Set(['no', 'nope', 'cancel', 'not yet', 'stop', 'dont', 'do not', 'never mind', 'nevermind', 'no thanks', 'not now']);
const MAX_WORDS = 6;
/** The longest message that can be a plain approval when exactly one thing is waiting. */
export const MAX_APPROVAL_WORDS = 14;

export const normalizeReply = (m: string) => m.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * 'yes' | 'no' | null for a bare reply (at most 6 words). `choice` = the waiting item is a Yes/No question ("Does Prakhar already know you?"):
 * then "yes, they are an existing contact" and "no, it is a cold contact" count too (they start with the answer).
 */
export function interpretReply(message: string, choice = false): 'yes' | 'no' | null {
  const n = normalizeReply(message);
  if (!n || n.split(' ').length > (choice ? 14 : MAX_WORDS)) return null;
  if (AFFIRM.has(n)) return 'yes';
  if (NEGATE.has(n)) return 'no';
  if (choice) {
    if (/^(yes|yeah|yep|yup)\b/.test(n)) return 'yes';
    if (/^(no|nope)\b/.test(n)) return 'no';
  }
  return null;
}

// "let the agent send it without my approval", "send on its own", "no need to ask me": the owner also wants the agent to send by itself.
const ALONE = new RegExp([
  '(?:and )?(?:then )?(?:let (?:the agent|it|them|nimbus|this agent) )?(?:send|sends|sending|go|run|work)(?: it| them| messages| on)?(?: on its own| by itself| by themselves| alone| automatically| without(?: my| me| any| the| asking| checking| needing)*(?: approval| approving| asking| ask| checking| confirmation| confirming))+',
  '(?:and )?(?:you )?(?:dont|do not) (?:need to )?(?:ask|check with|run it by) me(?: again| every time| each time| first)?',
  '(?:and )?no need (?:to|for) (?:ask|asking|approve|approval|checking)(?: me)?(?: again| every time| each time)?',
  '(?:and )?(?:stop|quit) asking me',
].join('|'), 'g');
const QUESTION_START = /^(what|whats|why|how|hows|when|where|who|which|whom|can|could|would|will|should|is|are|am|does|did|was|were|tell me|explain|show)\b/;
const NEGATION = /\b(no|not|nope|dont|do not|never|cancel|stop|reject|decline|deny|wont|cant|cannot|without|skip|hold off|wait|instead)\b/;
const CHANGE = /\b(change|but|also|except|only|edit|rename|replace|update|switch|set|add|remove|delete|different|another|later|tomorrow|when)\b/;
// A plain approval is made ONLY of approval words and filler. "send hi to Prakhar every 5 minutes" is a new task, not an approval, even though it says send.
const STRONG = /\b(yes|yeah|yep|yup|ok|okay|sure|approve|approved|approving|proceed|confirm|confirmed|absolutely|definitely|release|launch|correct|fine|go ahead|do it|looks good|looks right|sounds good|lets go|let us go|please do|create it|start it|send it|send them|start them)\b/;
const KNOWN = new Set(('yes yeah yep yup ok okay sure approve approved approving proceed confirm confirmed absolutely definitely release launch correct fine go ahead do it looks good right sounds lets let us please create start send them that this it the a and then now just all set done thanks thank you me my i im to for is are its thats great perfect good message messages draft one queue away on up agent').split(' '));
const REFUSAL_START = /^(no|nope|nah|dont|do not|cancel|stop|reject|decline|deny|not now|not yet|never mind|nevermind|please dont|please do not)\b/;

export interface OwnerReply { decision: 'yes' | 'no'; /** The owner also asked the agent to send on its own (applied after the approval, through the proper change). */ autonomy?: 'acts_alone' }

/**
 * The owner's reply to the ONE thing that is waiting. Up to about 14 words. A clear affirmation (an approve / send / start / go-ahead word, no negation,
 * no question, nothing else to change) is a yes; a clear refusal is a no; "approve it and let the agent send it without my approval" is a yes that also
 * switches the agent to send on its own. Anything else returns null (ambiguous: ask with buttons).
 */
export function interpretOwnerReply(message: string, opts: { choice?: boolean } = {}): OwnerReply | null {
  if (message.includes('?')) return null;
  const n = normalizeReply(message);
  if (!n) return null;
  const words = n.split(' ').length;
  if (words > MAX_APPROVAL_WORDS) return null;
  const bare = interpretReply(message, opts.choice === true);
  if (bare) return { decision: bare };
  if (QUESTION_START.test(n)) return null;

  const alone = new RegExp(ALONE.source).test(n);
  const rest = n.replace(ALONE, ' ').replace(/\s+/g, ' ').trim();
  const affirmed = STRONG.test(rest);
  const negated = NEGATION.test(rest);
  if (REFUSAL_START.test(rest) && !affirmed) return { decision: 'no' };
  const unknown = rest.split(' ').filter((w) => w && !KNOWN.has(w));
  if (affirmed && !negated && !CHANGE.test(rest) && unknown.length <= 1) return { decision: 'yes', ...(alone ? { autonomy: 'acts_alone' as const } : {}) };
  return null;
}
