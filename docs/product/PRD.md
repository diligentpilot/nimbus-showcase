# PRD: Chat-first AI platform for small businesses (GTM pack first)

Owner: PM. Date: 2026-11-25. Status: draft for Prakhar. Sibling docs: `IA-AND-SCREENS.md`, `MULTI-TENANCY-AND-ONBOARDING.md`, `MILESTONES.md`, `STORIES.md`, `OPEN-QUESTIONS.md`.

## 1. Problem

A small business in India has a leads problem and no one to work them. Enquiries arrive from Meta ads, forms and WhatsApp; the founder replies late, forgets follow-ups, and cannot afford an SDR team or a CRM admin. Existing "AI SDR" tools are built for US B2B, ignore DND/TRAI rules, and assume email-first. Generic chatbots can write a message but cannot safely send it, follow up for a week, or call.

We already have the hard part: an engine that runs a multi-channel cadence (email, WhatsApp, voice) with LLM agents that only propose actions and a policy gate that decides what is allowed (`src/engine.ts`, `src/policy.ts`, `README.md`). What we lack is (a) a way for a non-technical owner to use it without an `ADMIN_TOKEN` and four hand-built pages, and (b) a way for more than one business to use it at once. Today there is exactly one tenant: `leads.tenant_id` exists but nothing else is scoped (`src/schema.sql`), auth is one shared bearer token (`src/server.ts`, `/admin/*`), settings are one set per server (`settings` table).

## 2. Vision and the "pack" idea

"Tell the assistant a problem your small business has, and it gets worked on, safely, with you approving anything risky."

We do not build a GTM tool with a chat bolted on. We build a **platform** with a first **pack**.

**Platform (pack-independent, built once):** workspace, users and roles, contacts, conversations (all channels, one timeline), channels and credentials, the assistant (chat, tools, memory), workflows, approvals queue, safety gate (consent, suppression, calling hours, caps), audit log, usage metering, notifications.

**Pack (a bundle that teaches the platform one job):** a manifest containing
1. *Skills*: assistant tool definitions and prompt fragments (e.g. `propose_campaign`, `qualify_lead`).
2. *Agents*: the autonomous loop for that job (GTM: strategist, triage, writer, researcher in `src/agents/*`).
3. *Workflow templates*: ready-made flows the builder can load.
4. *Config schema*: the pack's playbook / settings form (GTM: offer, tone, qualification questions, `playbook.example.md`).
5. *Setup checklist items*: what a new workspace must do before it is live.
6. *UI blocks*: extra generative blocks (GTM: campaign plan, lead table).
7. *Report definitions*: funnel and KPIs for the pack.

Planned packs after GTM, in priority order (each chosen because it reuses contacts, channels, approvals unchanged): **Support** (inbound WhatsApp/email triage and FAQ answers with handoff), **Collections/finance follow-ups** (payment reminders, same DND and hours rules), **Ops/bookings** (reminders, no-show recovery), **Hiring** (candidate screening calls). We commit to the GTM pack only in v1, but every v1 data structure and API must be pack-neutral (see section 7 rules).

Rule of thumb for "platform or pack": if a second pack would need it unchanged, it is platform. Examples: DND/consent/calling hours (platform, a compliance gate, never pack-configurable downwards), approvals (platform), cadence logic and playbook text (pack), "lead" status machine (pack; platform sees a generic contact with a `pack_state` blob).

## 3. Target users

**Phase A, two launch clients (weeks, not months).** Two real small businesses, run by their owner, 1 to 5 staff, India-based, selling to other businesses or local consumers, with an existing lead source and a WhatsApp habit. The owner is not technical, checks the phone throughout the day, and will say "just tell me who to call". Prakhar onboards them personally, so sign-up polish is secondary to *reliability and safety*. They are the proof that the system works on real leads.

**Phase B, self-serve small businesses in India.** Owner-operators and tiny teams (1 to 20 people), agencies, clinics, coaching institutes, local services. They arrive from a link or referral, sign up alone, and must reach a first useful result in under 30 minutes without talking to us. Language: English UI, but lead conversations in English, Hindi, Hinglish (the engine already detects script; `src/inbound.ts` `detectScript`).

**Phase C, beyond India.** Same product, different compliance profile (a "region pack" for calling hours and consent rules). Not designed in detail now; we only avoid hard-coding IST and TRAI where a setting works (`CONTACT_WINDOW_*` are already env/settings).

Personas inside a workspace: **Owner** (decides, approves, pays), **Operator** (admin/member; works the queue daily), **Viewer** (accountant, advisor, read-only).

## 4. Jobs to be done

1. "When a new enquiry arrives, contact it within minutes on the channel it prefers, so I do not lose it." (Speed to lead: `docs/SPEED-TO-LEAD.md`.)
2. "When I have an old list, run a polite multi-touch follow-up without me remembering who is next." (Cadence engine.)
3. "When someone replies and needs a human, tell me right now with the context, and stay quiet on that person until I decide." (Handoffs, `handoffs` table.)
4. "When someone says stop, honour it everywhere, instantly, and never embarrass me." (`suppression`, `dnd_numbers`, DNC.)
5. "Let me ask in plain words what is happening and change what the system does, without learning a dashboard." (Chat as control surface.)
6. "Let me review what the AI is about to say before it goes out, until I trust it." (`APPROVAL_MODE`, `approvals`.)
7. "Show me what it cost and what it got me." (Report, cost per meeting, `src/ops/analytics.ts`.)
8. "Let my colleague help without giving them my keys." (Roles, per-workspace secrets.)
9. Later: "I have a different small-business problem (chasing payments, answering the same support question)." (Packs.)

## 5. Principles

1. **Chat first, not chat only.** Chat is the home screen and can do everything the rest of the UI can do, through tools. Tables, forms and the workflow builder exist because some things are better seen than described. Every screen is reachable from chat ("open Contacts filtered to...") and every chat result can open in a canvas/screen.
2. **Human in the loop by default.** New workspaces start at `APPROVAL_MODE=all`. The assistant *proposes*; sends, calls, bulk imports, deleting data, and safety loosening require an approval card. Autonomy is earned per workspace through the rollout ladder (section 8) and is reversible with one click (pause).
3. **Safe by default, compliance for India built in.** Consent value on every contact (`inbound`, `existing_contact`, `cold`); DND scrub before any list is contacted; calls and WhatsApp only in the 09:00 to 21:00 IST window, never widened; cold WhatsApp off; STOP on any channel suppresses all identifiers; the voice agent says it is an AI. The assistant cannot weaken these. Loosening a safety setting keeps today's typed-confirmation pattern (`review-off`, `cold-whatsapp`, `auto-first-touch`; `docs/RUNBOOK.md` section 1), and chat may *explain* but never *perform* it silently: it renders a confirmation card the human must type into. This stays true for a workspace owner too.
4. **The policy gate is the only door out.** The assistant, workflows and packs never call a channel adapter. They produce `Action`s; `checkAction` in `src/policy.ts` decides. This is the single most important architectural rule (`docs/CONTRACTS.md`) and is non-negotiable for new packs.
5. **Honest status.** Test mode is shown whenever a channel is dry-run; nothing says "sent" for something only recorded (carried over from `docs/UI-REDESIGN.md` principle 5).
6. **Plain words.** No funnel, adapter, throttle, DNC in the main UI. Say "asked us to stop", "held back because...". Developer detail is behind a fold.
7. **Tenant isolation is a hard wall.** Every query on tenant data filters by `workspace_id`; the assistant's tools run with the caller's request context `{ workspaceId, userId, role }` and cannot name another workspace. One workspace's keys are never visible to another, or to the assistant's prompt.
8. **Reuse, do not rewrite, the engine.** Multi-tenancy wraps the existing engine per workspace; we do not fork its logic.
9. **Everything the assistant does is auditable.** Who asked, which tool, which inputs (redacted), what happened. Exportable.

## 6. Scope

### v1 (the two launch clients can run live leads; a third business can sign up alone)

Platform:
- Email-code (magic link) sign-up and log-in, email verification, workspace creation, invites, four roles, workspace switcher.
- Per-workspace settings, secrets (existing AES-256-GCM scheme, key per workspace derived from master), channels (email, WhatsApp, voice), playbook versions, safety settings.
- Per-workspace engine loop (wakeups, deferred sends, approvals, handoffs).
- Migration of the existing deployment into workspace `default`; legacy `ADMIN_TOKEN` and `/app/` keep working until retired by the lead.
- Chat home with streaming, markdown, tool-call display, stop/regenerate/edit, history, attachments (CSV), command palette, mobile layout; generative blocks (lead table, approval card, campaign plan, call transcript, chart, setup checklist, workflow preview).
- Conversations (the unified timeline from `docs/UI-REDESIGN.md`), Contacts/Leads (import, add, filter, DNC), Approvals inline and as a queue, Configurations (channels, integrations, playbook, safety, voice agents), Team, Workspace settings.
- Workflows: a **template-based** builder in v1 (pick a template, edit steps, simulate, publish). The visual canvas is v1.5. See `OPEN-QUESTIONS.md` Q5.
- GTM pack: the existing cadence, inbound speed-to-lead, research brief, handoffs, calendar booking (Cal.com), report.
- Usage metering (counts of messages, call minutes, LLM tokens per workspace) and a Billing page that shows usage and "billing not enabled yet".
- Data export (JSON/CSV zip) and workspace delete, including a 14-day soft-delete window.
- Audit log view for owners/admins.

### Later (named so we do not design against them)

Visual workflow canvas; Stripe/Razorpay billing; Google/Microsoft sign-in and SSO; additional packs (support, collections, ops, hiring); voice agent builder with custom scripts per workspace; a second WhatsApp number per workspace; CRM sync (HubSpot, Zoho, Google Sheets); outbound SMS; multi-language UI; API keys for customers; marketplace for community packs; mobile app (the web app must work on a phone, a native app is later).

### Non-goals

- Replacing a CRM. We hold contacts and conversation history needed to work leads, not pipeline forecasting, quotes or invoicing.
- A general-purpose chatbot. The assistant answers about the workspace and its job; it refuses unrelated tasks and never sends outside the gate.
- Bypassing consent rules for performance. No "call anyway" toggle for DND.
- Buying phone numbers or running a telecom service ourselves. We integrate providers (Bolna, Sarvam, Meta, Resend/emailingagents).
- Hand-rolling a chat UI. We adopt the harness named in `docs/research/chat-harness-oss.md`.
- Enterprise features (SAML, custom roles, data residency choices) in v1.
- Fully autonomous operation for a new workspace on day 1.

## 7. Design rules that prevent a GTM-only dead end

1. UI and API say **contacts**, not leads. In the database v1 keeps the `leads` table (renaming is risk for no gain); the API layer presents `contact` objects. A contact carries `pack_state` (GTM: status NEW/CONTACTED/..., consent, attrs).
2. **Conversations** are keyed by contact, not by campaign. A support pack reuses the same timeline.
3. **Workflows** use generic nodes (trigger, wait, send message, call, ask a human, condition, tag). Cadence steps are one template of them.
4. **Skills are registered by packs**; the assistant core has no GTM words in code, only in the GTM pack's skill and prompt files (`src/assistant/*` owned by AI engineer).
5. **Settings** are namespaced: `platform.*` and `pack.gtm.*`. Playbook is the GTM pack's config document, not a platform concept.
6. **Safety gate** takes a `purpose` (marketing, service, transactional) so later packs can have different consent rules without weakening the marketing path. v1 only implements marketing; unknown purposes default to the strictest.
7. **Setup checklist** is data (items with `id`, `title`, `done(ctx)`, `owner`), each pack adds items.

## 8. Rollout ladder (safe autonomy), per workspace

Taken from `README.md` and `docs/RUNBOOK.md` sections 3 and 4. A workspace has a `mode` visible in the UI header:

| Mode | Channels | `APPROVAL_MODE` | Meaning |
|---|---|---|---|
| Dry run | all dry-run | all | Everything is recorded, nothing sent. Default for a new workspace. |
| Shadow | live to the owner's own number/email, then to real leads | all | Every outbound draft waits for human approval. |
| Assisted | live | `calls_only` | Messages go out; calls need approval. |
| Autonomous | live | `off` | Only after the exit criteria in `MILESTONES.md` section QA/go-live. |

Moving up a rung is an owner-only action with a typed confirmation, and the assistant can recommend it (with evidence: approval acceptance rate, rejection reasons, error count) but never perform it.

## 9. Success metrics

Launch (first 6 weeks, two clients):
- **Zero compliance incidents**: 0 messages or calls to suppressed/DND/out-of-hours contacts (policy blocks are expected; sends are not). Measured from `events` where `message_sent`/call placed and policy state at send time.
- Median **first-touch time for inbound leads** within contact hours: under 5 minutes in Assisted/Autonomous (the existing "Speed to lead" card).
- **Approval acceptance rate** (approved without edit / total) above 80% for two consecutive weeks before moving to the next rung.
- Each client: at least **20 real leads worked** and **1 meeting booked** or an equivalent defined outcome in the first 3 weeks.
- Owner opens the app at least 5 days of 7 (retention proxy).
- **Mean time to handle a "Needs you" item**: under 2 working hours.

Self-serve (after M6):
- Activation: sign-up to "first approved message" (or first test call) within 30 minutes for 50% of workspaces.
- Setup completion: 60% of workspaces finish the checklist within 7 days.
- Week-4 retention: 40% of activated workspaces still have an action in week 4.
- Assistant quality: tool-call success rate above 95%; "assistant proposed something the user rejected for being wrong" under 15%; hallucinated-contact-data incidents 0 (eval suite in `src/assistant/*`).
- Reliability: 99% of engine ticks complete; no cross-tenant read in the isolation test suite (a release gate, not a metric).

## 10. Risks (the ones that matter)

1. **Cross-tenant leak** from a missed `workspace_id` filter. Mitigation: a repository layer that requires a context object, plus an automated test that runs every route as workspace B and asserts no workspace A rows (acceptance in `MILESTONES.md` M1).
2. **The assistant sends something it should not.** Mitigation: it has no send tool, only `propose_*` tools that create approvals or workflow drafts; the gate is below it.
3. **Baileys WhatsApp** (linked phone) is one session per workspace and is against WhatsApp terms for bulk use; risk of ban. Cold WhatsApp stays off. Official Meta Cloud API is the recommended default for self-serve (see `OPEN-QUESTIONS.md` Q6).
4. **PGlite is single-process.** Multi-tenant needs real Postgres (`DATABASE_URL`) in production. The VM already runs Postgres (`docs/START-HERE.md`, backups section).
5. **Two clients arrive before multi-tenancy.** Interim: a separate legacy instance per client (see `MULTI-TENANCY-AND-ONBOARDING.md` section 11).
6. Scope creep from "any problem": the pack manifest is a design constraint now, a second pack is a v2 project.
