# Home Agent concept (replaces the dashboard Home and the "Ask assistant" panel)

Status: proposal, 2026-11-25. Supersedes IA-AND-SCREENS.md section 3.1 and the Today/Dashboard parts. The rest of that doc (Contacts, Settings, generative blocks in section 5) stands. Interface language: English only. POC: no safety/compliance screens, only a per-agent "Asks first / Acts alone" switch.

## 1. Core idea

The Home IS the primary agent: one persistent, named, friendly agent with memory that greets you first and tells you what happened while you were away. Everything else (agents, people, replies, approvals) is either a view the agent opens in the conversation, or a setting. Nobody visits a dashboard, but everybody answers a friend who has something to say, so we build the friend and delete the dashboard.

## 2. Name, personality, tone

Names (pick one; the cloud character stays as its face):
- **Nimbus** (recommended): calm, quietly capable, a little wry.
- **Puff**: warm, playful, short sentences.
- **Cirrus**: crisp, precise, understated.
- **Drift**: relaxed, never rushed.

Personality: a competent chief of staff who happens to be a cloud. Warm, brief, never gushing. One light touch per screen at most (a small cloud wobble, one cheerful word), never jokes about money, errors or people's replies.

Tone rules: (1) one sentence first, detail only on request; (2) lead with the outcome, then the ask; (3) say numbers as words people use ("3 replies", not "reply rate 4.2%"); (4) one question at a time; (5) no jargon (no "pipeline", "sequence", "workflow" unless the user used it); (6) no exclamation marks except in success; (7) no emojis in text, the cloud carries the emotion; (8) always offer the next tap.

Sample lines (Nimbus):
- Greeting: "Good morning, Asha. Quiet night, good news."
- Nothing to do: "All clear. Lead Outreach is working; I will tap you if anything needs you."
- Needs you: "Two things need you. Want to go through them?"
- Approval: "Priya replied asking for a quote. Here is my draft. Send it?"
- Success: "Meeting booked: Ravi, Thursday 4 pm. Added to your calendar."
- Error: "WhatsApp stopped sending. I paused it so nothing is lost. Reconnect it in one tap?"
- Waiting: "Calling 12 leads now. I will have results in about 10 minutes."
- Goodbye: "Done for now. I will keep going and be here when you are back."

## 3. Home behaviour

**On screen at arrival: 4 things, nothing else.** Centered, lots of white space.
1. Greeting with the cloud (name + one friendly line).
2. One-line briefing ("Overnight: 14 calls made, 3 replies, 1 meeting booked.").
3. One big input ("Tell Nimbus what you need...", mic icon inside it).
4. Three suggestion chips, context-aware ("Show replies", "What needs me?", "Create an agent").

No sidebar labels, stats, feed, tabs or panel on Home.

**"Needs you" items.** If any exist, the briefing's second sentence is the ask ("2 things need you."), and chip 1 becomes "Go through them". Tapping starts a walkthrough inside the conversation: ONE card at a time, with the item in plain words and exactly three buttons: **Approve / Edit / Skip**. After each, the next card slides in; a quiet "1 of 2" shows progress. At the end: "That is everything. Nice." Skip means "ask me later", never lost.

**Proactive reporting.** The agent speaks first on arrival (the briefing, max one sentence, generated from what changed since last visit). Between visits it pings only for: needs-you items, a booked meeting, a broken channel. Everything else waits for the next briefing. No digest lists.

**After the user types.** The input moves to the bottom, the agent replies in a normal chat stream with at most one generative card (replies list, lead table, plan card). Cards show 5 rows max with "Show more". Streaming, stop and edit come from the chat harness already chosen.

**Getting out of a task.** Every card has a visible "Back to Home" (cloud icon, top left, always) and the input always accepts "never mind" or Esc. Home resets to the 4 elements; old chats are not listed and not browsable. The agent's memory, not a history list, is how past work is recovered ("what did we decide about pricing?").

## 4. Cognitive-load budget

- Max 4 elements on Home; max 1 card plus input on any chat screen; max 5 rows per list; max 3 buttons per card.
- One primary action per view (filled button); everything else is text-style.
- Progressive disclosure: summary line first, details behind "Details"; advanced options (channels order, hours, caps) live only behind "Change how it works" on an agent.
- No numbers without a sentence around them.
- Light theme only for now: white/warm off-white, soft sky-blue accent (cloud), generous radius. No navy.

Deliberately REMOVED from build 1: stats grid, activity feed list, side "Ask assistant" panel, always-visible tab strip, navy sidebar with text labels, separate Today/Dashboard pages, visible chat history list.

## 5. Navigation

Slim icon rail on the far left, icons only (tooltip on hover), collapsing to a menu on mobile. Four destinations:
1. **Home** (the agent, default)
2. **Agents** (grid of agent cards + "New agent")
3. **People** (leads/contacts, searchable table)
4. **Settings** (workspace, channels, team, billing placeholder)

Inbox and Approvals have no destination: "Show replies" and "What needs me?" are chips and commands that render those lists as cards inside the conversation. A notification dot on the Home cloud means the agent has something to say. Cmd+K opens the same input from anywhere.

## 6. Creating an agent by one sentence

Entry: the "Create an agent" chip, the Agents page, or just typing the sentence on Home. Templates (Lead Outreach, Follow-ups, Support replies) appear as chips only when the user asks "what can you do?".

Script:
- User: "Reach out to my leads: voice call first, then WhatsApp, then email, repeat every 2 days until they book a meeting or opt out."
- Nimbus: "Got it. Here is the plan." **Plan card**: name "Lead Outreach"; 3 steps drawn as call, WhatsApp, email with "every 2 days"; stops when "meeting booked or opted out". Buttons: Looks right / Change.
- Nimbus: "Two things I need first." **Small inline cards, one at a time:** "Who are your leads?" (upload CSV / pick existing) then "Connect WhatsApp" (one button). Voice and email already connected are skipped silently.
- Nimbus: "Here is a test run with Ravi." Shows the actual call script, WhatsApp text and email as three compact previews, labelled "nothing sent yet". Buttons: **Start** / Edit.
- User taps Start. Nimbus: "Lead Outreach is live. I will report tomorrow morning." Mode defaults to Asks first.

**Opening a running agent** shows one calm status card: name + green "Working" dot; one sentence of what it is doing now ("Calling Priya, 3 of 12 today"); a read-only flow map (3 to 5 nodes, current step highlighted, no editing); three controls: **Pause**, **Asks first / Acts alone** toggle, **Ask Nimbus** (opens Home with this agent in context). "Change how it works" is a text link, not a builder.

## 7. First-run onboarding (4 steps)

1. Sign up (email or Google), one field: workspace/business name.
2. Nimbus appears full-screen: "Hi, I am Nimbus. What does your business sell, and who do you sell to?" (one text answer).
3. Nimbus: "Thanks. What would you like off your plate first?" with 3 chips (Reach out to leads, Follow up on quotes, Answer customers). Typing a sentence works too.
4. Runs the agent-creation script (section 6); asks only missing setup; test run; Start. Lands on Home with the briefing "Lead Outreach is live."

## 8. Success criteria (a stranger can test)

1. A new user says what to do within 5 seconds of seeing Home, with no instruction.
2. Count of distinct interactive elements on Home at arrival is 4 or fewer (excluding the rail).
3. A new user creates and starts Lead Outreach from one sentence in under 3 minutes, without opening any settings page.
4. A user with 3 pending items clears all of them in under 60 seconds using only Approve / Edit / Skip, never leaving Home.
5. Asked "what is happening right now?", a user answers correctly from the briefing or the agent's status card in under 10 seconds, and nobody asks where chat history is.

## Addendum (2026-11-25, decided with the user): continuous companion, hybrid opening, persistent memory

**One thread per person, forever.** Nimbus is one persistent agent; there is no "New chat". For now the product is designed for a single user per workspace; later each person gets their own thread, with the workspace's business memory shared.

**Hybrid opening rule.** On each visit:
1. Away for more than about 4 hours, or something needs the owner: show the arrival state (greeting, a one-line "since you were last here" briefing, live status, input). It shrinks into the thread the moment the owner types or taps.
2. Back within about 4 hours with nothing new: resume the thread at the bottom, where they left off.
3. Always: the full history is one scroll up; resolved items from earlier days collapse into a day summary row.

**Memory (companion feel).** Memory is visible, editable and persistent, stored per user and workspace in the database:
- Four kinds: business facts, owner preferences (tone, hours, summary time), per-contact notes ("Priya prefers WhatsApp in the evening"), and standing watches ("keep an eye on Rao Hospitality").
- Every item records where it came from (said by the owner, on a date) and can be forgotten with one click; forgotten items are never used again.
- The full conversation is stored. The model receives a rolling summary, the memory items, and retrieved older messages when relevant; it never depends on the raw history fitting in its context window.
- Nimbus uses memory out loud now and then ("You asked me to keep an eye on Rao Hospitality. They replied."), so the owner can see that it remembers.
- Mockup: the Activity button opens a panel with two tabs, Activity and Memory (docs/design/v2/home-welcome.html).
