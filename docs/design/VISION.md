# VISION: a chat-first workspace for small businesses

Status: PROPOSAL for the user's approval. Date 2026-11-25. Design only; nothing is built. Companion files: `THEME.md` (tokens), `COMPONENTS.md` (inventory), `mockups/index.html` (clickable screens with a live theme switcher).

## 1. What we are designing
A place where a shop owner types (or says) a problem in plain English, and the assistant solves it, asking before it does anything that touches a real customer. GTM follow-up is the first "pack"; later packs (payment reminders, support, hiring) reuse the same shell. The two launch clients are Delhi NCR small businesses (an HVAC dealer and a distributor), so every sample in the mockups comes from that world.

## 2. Personality
A capable, slightly formal younger colleague who has read your price list: **calm, plain-spoken, careful with your customers**. It says "Found them. We can WhatsApp 21" rather than "Successfully retrieved 21 records". It never shouts, never uses exclamation marks, never says "AI-powered". It is honest: while a channel is in test mode a persistent banner says "messages are recorded, not sent", and the UI never shows "sent" for something that was only recorded (carried over from `docs/UI-REDESIGN.md`).
Visually: calm teal, quiet neutrals, hairline borders, generous but not wasteful space. No purple gradients, no sparkle spam (one small spark icon marks the assistant), no glassmorphism.

## 3. Three principles
1. **Say it, see it, approve it.** Everything starts as a sentence. The assistant answers with the right *object* (a table, a plan, a draft), not a paragraph. Anything that writes to the outside world is a card with an explicit Approve button, the exact text, the exact recipients, and the safety checks that passed. Chat is the front door; cards and queues are where trust is built.
2. **What needs me, then everything else.** Home is the prompt box plus a short "Needs you" strip (replies waiting, drafts to approve, things running). One primary button per screen. Detail is one click away, never in the way.
3. **Works where the owner already is.** Phone first, WhatsApp-shaped, plain English, light on data, readable in sunlight, forgiving of thumbs. Every approval and alert must also be reachable from a notification, not only from the app.

## 4. How chat-first with a left rail works for "any problem"
The rail is small and stable; the *work* is unbounded because it happens in chat. We therefore avoid a nav item per feature.

Rail (desktop; bottom tabs on mobile): workspace switcher, **New chat** and search, then **Home** (chat), **Inbox**, **Contacts**, **Automations**, **Approvals** (badge), **Settings**. Under that, user-made objects appear as named rail items (Campaigns, and later Lists), the pattern agaria.ai uses, then **Recent chats**. Footer: setup progress, profile, theme.

Why it scales: a new pack (say payment reminders) adds *no* top-level item. Its objects appear in the existing places: overdue invoices are Contacts with a view, reminder runs are Automations, a draft message is an Approval, a customer reply is in the Inbox. Packs themselves are discovered in Settings and in the command palette ("Add a pack"). The assistant is the router: "chase unpaid invoices" works the first day because chat is generic; the rail only changes when a *new kind of object* needs a home.

## 5. Generative cards, canvas and command palette
- **Generative UI cards (inline in chat).** The assistant replies with typed blocks: tool-step list (collapsed "Searched contacts, 38 found"), lead table, campaign plan, message draft, approval card, call transcript, chart, setup checklist, connect card (QR for WhatsApp), question card. Each block is bound to a real record, so a table row opens the contact and an approval writes to the existing approvals table. Every block has a plain-text fallback so the same answer can go to WhatsApp or email.
- **Canvas / artifact side panel (right, 420px).** Anything you will *work on* rather than read opens in the panel with tabs and a version tag: the campaign plan, the message and its WhatsApp preview, the audience. Chat stays on the left as the conversation about the artifact. On a phone the panel becomes a full-screen bottom sheet. Cards in chat are summaries; the panel is the editor. Panel is v1.1 if scope forces a choice (see open questions); the inline cards ship first.
- **Command palette (Ctrl or Cmd K).** One box for: jump to anything (contact, chat, automation), run a command (New chat, Pause all outreach, Switch workspace, Go live, Add a pack), and "Ask the assistant" as the last row so any unmatched text becomes a chat. Same entry is the search icon in the rail and on mobile. Keyboard map matches the chat harness research: Ctrl+Shift+O new chat, Esc stop, Up-arrow edit last message, `/` commands, `@` contacts.

## 6. What makes it feel like ChatGPT, Claude or Grok and not a dashboard with a chatbot bolted on
1. **The composer is the hero**, centred, large, rounded, with attach, voice, mode ("Ask first" / "Auto for low-risk" / "Plan only") and suggestion chips. It exists on every main screen via the palette, and is the Home screen.
2. **Streaming that behaves**: text appears smoothly, tool steps appear as they happen, Stop is always one key, regenerate/copy/edit sit under each message, scroll never jumps, long tables do not reflow while streaming. We reuse a mature harness (assistant-ui) for this; we do not hand-roll it.
3. **Answers are objects, not walls of text** (cards, tables, plans) with the actions attached, which dashboards cannot do and plain chat cannot do safely.
4. **One conversation holds the whole job**: from "find leads" to "approve" to "how did it go" without leaving the thread. The Inbox, Contacts and Automations screens are *views onto the same records*, each with an "Ask the assistant about these" button pre-scoped to the selection.
5. **Typography and motion are quiet and fast**: one font family, 14.5px reading size in chat, no decorative animation, 120ms interactions.
6. **It remembers**: playbook, tone, price rules and past approvals are used and cited ("Read your playbook, v4").

## 7. Mobile and the Indian small-business context
- **Mobile first.** Bottom tabs (Home, Inbox, Approvals, People, More). Single column; the lead table becomes tappable cards; approvals have a 44px full-width primary button; the canvas is a bottom sheet; the composer sits in the thumb zone with a mic. Layout is checked at 390px (`mockups/mobile-home.html`) and works down to 360px.
- **WhatsApp-first users.** The thread UI deliberately echoes WhatsApp (bubbles, ticks, 24-hour window indicator, template status) so the owner reads it without training. Approvals will also be deliverable as WhatsApp quick-reply buttons to the owner; the open-ended assistant stays in the app (WhatsApp Business API terms restrict general-purpose bots, per `docs/research/gtm-ui-landscape.md` section 4; legal reading unverified).
- **English only.** Decision (user, 2026-11-25): the interface is strictly English, with no Hinglish or Hindi strings anywhere in UI copy, sample content, placeholders or suggestion chips. Contact names and message content a business owns may contain other scripts, so the font stack keeps a Devanagari fallback for rendering only. Voice input is a first-class composer button.
- **Low-end Android, patchy 4G.** Skeletons not spinners, text first, lazy canvas panel, no webfonts required for Hindi, no heavy animation, charts as light SVG with a table fallback, resumable streams. Targets for build: initial JS under 200KB gzipped for the shell; chat usable before the canvas code loads. (Targets, not yet measured.)
- **Numbers and money** in Indian format (Rs 1,24,000; lakh and crore), IST everywhere, per-message costs in rupees.
- **Trust and compliance cues, visible not buried**: Test mode banner; per-person consent chips ("WhatsApp opt-in: replied first", "Not on DND list"); quiet-hours and daily-limit chips on every approval; "5 skipped: asked to stop"; template approval status; "No audio is stored" on calls; a visible, always-on STOP/DND rule in Safety. We do not claim legal compliance in the UI; we show the checks the policy layer actually ran. (TRAI specifics are unverified; see the landscape research.)

## 8. Information architecture and how it reconciles with the research
Sources read: `docs/research/gtm-ui-landscape.md` (Researcher A, which includes agaria.ai and Pancake) and `docs/research/chat-harness-oss.md` (Researcher B). I also opened agaria.ai and pancake.ai myself on 2026-11-25 (public pages only; no sign-up).

What I took from Agaria: workspace switcher top-left; a prompt box as the home screen; "Actions needed" feed under it; named Campaigns in the rail; People table with "why this fits"; vertical step-list workflow; an "Ask the assistant" button on every data screen; analytics as a single strip. What I took from Pancake: warm, confident type on cream (informed the Mitti option); price per workspace with unlimited teammates (Team settings say "unlimited teammates"); sourced, dated person records (Contact detail shows source and consent). What I took from Frontrunner: canvas side panel, "waiting" state, read/write tagging on tool steps.

| Topic | Researcher A recommends | This design | Why we differ |
|---|---|---|---|
| Rail | Home, Chats, Contacts, Inbox, Automations, Approvals, Packs, Settings | Home, Inbox, Contacts, Automations, Approvals, Settings; Campaigns and Recent chats as sections | "Chats" is a list, not a destination: it lives as Recent chats in the rail plus a palette search, saving a nav slot. "Packs" moves into Settings and the palette because it is visited rarely (A's own open question). |
| Naming | Inbox, Automations, Settings | Same | Brief's "Conversations / Workflow builder / Configurations" map to Inbox / Automations / Settings. Mockup file names keep the brief's names. |
| Workflow builder | Step list first; node graph later | Both views for one flow: Steps tab and Canvas tab, plus Runs | The user asked for a visual builder concept. Canvas is read-mostly in v1 (edit via chat or step list); we flag it as the later-phase item. |
| Home | Prompt box, Needs-you feed, Running, Checklist | Home is the chat itself with a Needs-you strip at the top; the full feed is shown in the empty state of a new chat (mobile-home shows the strip) | Chat is the home per the brief; a feed above an empty prompt appears only before the first message. |
| Approvals | Dedicated queue with tabs | Approval card inline, inbox drafts inline, and an Approvals rail item with badge | Same intent; the queue screen itself is not mocked (listed in COMPONENTS as TODO). |
| Mobile tabs | Home, Chats, Inbox, Approvals, More | Home, Inbox, Approvals, People, More | Contacts is used more than a chat list by owners; Chats via Home. |
| Blocks | 16 block types | All 16 are in COMPONENTS; 8 are drawn in mockups | Scope of a mockup pass. |

Researcher B (chat harness): picks `assistant-ui` primitives with the AI SDK UI message stream, tool renderers per tool name, `data-*` parts for blocks and the side panel, `tool-approval-request` for approvals, BranchPicker and ThreadList. Design alignment: the Thread, Composer, BranchPicker and ThreadList primitives are styled with our tokens (COMPONENTS.md maps each); our approval card is the renderer for `request_approval`; the lead table, plan and chart are `data-*`/tool renderers; the canvas panel is driven by `data-artifact` parts. One difference: B lists `cmd+shift+O` for new chat, which Chrome reserves on some platforms; we show it but treat it as customisable. No conflicts otherwise.

## 9. Not covered (be honest)
No Approvals queue page, no Command palette mockup frame, no empty/error/loading states drawn (specified in COMPONENTS.md), no accessibility audit with a screen reader yet, no performance measurement.

## 10. Questions for the user
1. Direction: Neem (recommended), Mitti, or Ink?
2. Canvas panel in v1, or inline cards first and the panel second?
3. Interface language: decided, English only.
