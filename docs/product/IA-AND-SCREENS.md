# Information architecture and screens

Owner: PM. Date: 2026-11-25. Builds on `docs/UI-REDESIGN.md` (four screens: Today, Conversations, Leads, Setup) and the existing UI API in `src/ops/ui-api.ts`. The new app lives in `web/*` and calls `/api/v1/*`; the legacy `ui/` keeps working on `/admin/*` until retired.

## 1. Shell

```
+------+--------------------------------------------------+
| ws ▾ |  Header: workspace mode chip (Dry run / Shadow /  |
|      |  Assisted / Autonomous), test-mode banner, Pause, |
| Chat |  Cmd-K, user menu                                 |
| Conv |---------------------------------------------------|
| Work |                                                   |
| Cont |   main screen            |  canvas / detail panel |
| Conf |                          |  (opens from chat)     |
|------|                                                   |
| Team |                                                   |
| Sett |                                                   |
| Bill |                                                   |
+------+---------------------------------------------------+
```

Left rail order and URLs (hash or path routing is the frontend's call):

| Item | Route | Role to see | Badge |
|---|---|---|---|
| Chat (home) | `/` | all | pending approvals + open handoffs |
| Conversations | `/conversations`, `/conversations/:contactId` | all | open handoffs ("Needs you") |
| Workflows | `/workflows`, `/workflows/:id` | all (edit: member+) | drafts awaiting publish |
| Contacts | `/contacts`, `/contacts/:id` | all | none |
| Configurations | `/config/channels`, `/config/integrations`, `/config/playbook`, `/config/safety`, `/config/voice` | admin+ edit, others read-only (secrets hidden) | red dot if a live channel is failing |
| Team | `/team` | all see list; owner/admin manage | none |
| Workspace settings | `/settings` | admin+ | none |
| Billing and usage | `/billing` | owner (viewer: usage only) | none |

Global elements: workspace switcher (top of rail), command palette (Cmd/Ctrl-K: navigate, "ask the assistant", jump to contact by name/phone), a persistent "Pause outreach" control (maps to `POST /admin/pause`, `state.paused` in `src/server.ts`; per workspace in the new API), a test-mode banner whenever any channel is dry-run (carried over from `docs/START-HERE.md`), Sign out.

Mobile (375 px): rail collapses to a bottom bar with Chat, Conversations, Contacts, More. Chat composer is pinned; canvas opens full screen.

## 2. Cross-cutting state rules (apply to every screen)

- **Loading:** skeleton rows, never a blank page; after 8 s show "still loading" with retry.
- **Error:** inline error with a plain sentence and Retry; a 403 shows "Ask an owner/admin for access", never a stack. A 401 returns to log in preserving the route.
- **Empty:** says what this screen is for and offers one primary action *and* a chat prompt ("Ask the assistant to ...") that pre-fills the composer.
- **Viewer role:** all mutating buttons hidden, not disabled with no reason. Chat is available to viewers in *read-only mode* (tools limited to read tools; server-enforced, not UI-enforced).
- **Test mode honesty:** a message recorded but not sent is labelled "Recorded, not sent".
- Copy: sentence case, verb-first buttons, no "please", no "successfully", no exclamation marks.

## 3. Screens

### 3.1 Chat (home)

**Purpose:** the control surface. The user says what they want or asks what is happening; the assistant answers with text and generative blocks, and proposes actions that the user approves in-line.

**States**
- *Empty, new workspace (day 0):* greeting, the **setup checklist block** (see 5.6), and 3 suggested prompts. Never a blank screen.
- *Empty, configured workspace:* "Needs you" summary block (open handoffs, drafts waiting), 4 suggested prompts ("Who replied today?", "Import a lead list", "Why was X held back?", "How did this week go?").
- *Loading:* streaming tokens; tool calls appear as collapsible rows ("Looked up 12 contacts") with spinner.
- *Error:* model unavailable shows "The assistant is not available right now. Everything else still works" with a link to Conversations (the engine falls back to templates independently; `STRATEGIST_DEADLINE_MS` behaviour in `docs/RUNBOOK.md` 6c); a failed tool shows the tool row in error with the reason and a "Try again" button.
- *Populated:* thread history in a left sub-list (search, rename, delete), newest first.

**Primary actions:** send message; attach CSV/image/PDF (CSV triggers the import flow); stop; regenerate; edit last message; copy; thumbs up/down with reason (feeds evals); open block in canvas; keyboard: Enter send, Shift-Enter newline, Esc stop, Cmd-K palette, Up edits last.

**What the assistant can do from here (tool catalogue, v1):**
- Read tools (any role): `list_contacts`, `get_contact`, `get_conversation`, `list_handoffs`, `list_approvals`, `get_report`, `get_setup_status`, `explain_block` (why was this held back; reads policy reasons), `list_workflows`, `get_usage`, `search_playbook`.
- Propose tools (member+; create approvals or drafts, never send): `propose_reply`, `propose_campaign`, `propose_import`, `propose_workflow`, `propose_playbook_edit`, `propose_settings_change`, `propose_invite`.
- Decide tools (only run when the *user* clicks the card, never when the model says so): approve/reject draft, resolve handoff, mark booked/closed/DNC, pause/resume, publish workflow.
- Never available to the assistant: send a message directly, change safety settings, change approval mode, read secrets, delete data, change roles, anything outside the caller's workspace.

### 3.2 Conversations

**Purpose:** one chronological timeline per person across WhatsApp, email, calls; where humans read, reply, approve drafts, take over. Spec is `docs/UI-REDESIGN.md` Screen 2, backed today by `GET /admin/conversations` and `/admin/conversations/:id` in `src/ops/ui-api.ts` and `src/ops/conversations.ts`; `GET /admin/handoffs`, `POST /admin/handoffs/:id/resolve`, `POST /admin/leads/:id/reply`.

**States:** *Empty:* "No conversations yet. They appear when a contact is messaged or writes to you" + Add contacts. *Loading:* list skeleton, thread skeleton. *Error:* list-level retry; a thread that fails to load keeps the list. *Populated:* list (Needs you first, then newest), filters All / Needs you / Waiting for OK / Booked / Stopped, thread with channel chips, inline approval cards, call cards with transcripts, "what we know about them" research fold, reply box with per-channel availability reasons.

**Primary actions:** reply (WhatsApp, email, call now), approve/edit/discard draft, take over / hand back to AI, mark booked, close, mark do-not-contact (confirm).

**From chat:** "show me Priya's conversation" renders a thread block; "reply to Priya: we can do Thursday" creates a `propose_reply` approval card; "who needs me?" renders the handoff list.

### 3.3 Workflows (builder)

**Purpose:** see and edit what the system does for a contact over time, beyond the default cadence: trigger, steps, waits, conditions, human checkpoints. v1 is **template-based** (list of steps in an ordered editor with simulation); canvas is v1.5.

**Data model (platform-neutral):** `workflow { id, workspace_id, name, pack, status draft|published|archived, version, trigger, steps[] }`; node types `trigger` (new contact, inbound lead, tag added, manual), `wait`, `send_message` (channel, template or "AI writes within playbook"), `call`, `ask_human`, `condition` (replied, answered, intent, time window), `tag`, `end`. Every `send_message` and `call` node is still gated by `checkAction`. Today's baseline cadence (`src/baseline.ts`) and inbound first-touch (`src/inbound.ts`) are exposed as two *system templates* that can be cloned, not edited in place.

**States:** *Empty:* two templates (Cold follow-up, Inbound speed-to-lead) + "Describe a workflow to the assistant". *Loading:* skeleton list. *Error:* validation errors pinned to the offending step ("Step 3: WhatsApp to cold contacts is not allowed"). *Populated:* list with status, version, contacts currently in it; editor with preview and a **Simulate** button that runs the workflow against a sample contact in dry-run and shows what each step would do and which gate would block it.

**Primary actions:** create from template, edit steps, simulate, publish (owner/admin, with approval card because it changes behaviour for live contacts), pause, archive, enrol a contact or a filtered set.

**From chat:** "set up a 3-touch follow-up for people who didn't reply in 2 days" returns a **workflow preview block** with Publish / Edit in builder / Discard.

### 3.4 Contacts / Leads

**Purpose:** the list of people the workspace works, with consent and status, and where lists enter the system. Backed today by `GET /admin/leads` (`src/ops/ui-api.ts`), `POST /admin/leads/import`, `POST /admin/leads/intake`, `POST /admin/dnd`, DNC action.

**States:** *Empty:* import CSV drop zone, add one, connect inbound form/Meta lead ads, and a chat prompt. *Loading:* table skeleton. *Error:* import errors listed per row (skipped: duplicate, suppressed, bad phone/email, matching the import summary in `docs/RUNBOOK.md` section 2). *Populated:* table with name, company, phone, email, source, consent, status word, last activity, owner, tags; filters and saved views; bulk select.

**Primary actions:** import CSV (choose consent in plain words, optional DND list, preview before commit), add one, mark do-not-contact, enrol in workflow, export, delete (admin; confirm). Contact detail page: profile, consent history, timeline, research brief, workflows, notes.

**Rules:** consent is required at import with no default of "inbound"; the default selection is "cold (I bought or scraped this list)". Consent values map to `leads.consent` today.

**From chat:** "import this list as existing customers" (attached CSV) returns an **import preview block** (counts, warnings, DND matches) and an approval card before anything is written.

### 3.5 Configurations

Tabs, admin+ edit, member read-only without secrets. Backed today by `GET/PUT /admin/settings`, `/admin/playbook`, `/admin/setup`, `/admin/whatsapp/*` and the schema whitelist in `src/settings/schema.ts`.

**Channels** (email, WhatsApp, voice): per channel a status (Live, Test mode, Needs setup, Failing), Connect/Edit inline, test actions (Test email, WhatsApp pairing QR or Meta Cloud credentials, Test call, matching `POST /admin/setup/test-email|test-call` and `GET /admin/whatsapp/qr`), daily limits and why paused. *Empty:* each channel card in Needs setup with the three plain steps. *Error:* last provider error with timestamp; secrets never shown after save ("saved, last 4: ...").

**Integrations:** Cal.com booking (webhook URL with Copy, secret), inbound lead webhook and Meta Lead Ads (`/webhooks/leads`, `/webhooks/meta-leads`; `docs/SPEED-TO-LEAD.md`), Telegram notifications, later CRM/Sheets. Webhook URLs must include the workspace (see multi-tenancy doc 7).

**Playbook:** the GTM pack's config doc (offer, tone, proof points, inbound acknowledgement, qualification questions) with version history (last 20 kept, restore), diff, "Ask the assistant to improve this" (produces `propose_playbook_edit` diff card). *Empty:* a guided questionnaire that writes a first playbook from 6 answers.

**Safety:** approval mode / rollout rung, contact window (default 09:00 to 21:00, cannot widen beyond regional law default), cold WhatsApp (off), DND list upload and last scrub date, suppression list view (read, add; remove is owner-only with confirm), daily caps, `CONVERSATION_MAX_REPLIES_24H`, pause. Lowering safety keeps the typed-confirmation ceremony. Every change appears in the audit log (key and action only, as `settings_audit` does).

**Voice agents:** voice provider (Bolna or Sarvam), agent persona name and opening line, language, AI disclosure line (locked on), test call. v1: one agent per workspace configured from the playbook; later multiple.

**From chat:** "connect WhatsApp" opens the pairing or credentials card; "why can't we call after 9?" explains; "change the follow-up tone to friendlier" proposes a playbook diff. Safety changes: the assistant explains and links to the Safety tab, it does not apply them.

### 3.6 Team

**Purpose:** members, pending invites, roles. **States:** *Empty (only owner):* "Invite a teammate" with email field and role. *Populated:* table (name, email, role, last active), pending invites with Resend/Revoke. *Error:* invite to an existing member says so. **Actions:** invite, change role, remove, transfer ownership (owner). **From chat:** "invite ravi@x.com as member" renders an invite approval card (owner/admin only).

### 3.7 Workspace settings

Name, logo, timezone (default Asia/Kolkata), business details used by the voice/email identity (`COMPANY_NAME`, `SENDER_NAME`), default language, notification preferences (Telegram, email digest), data export, delete workspace (owner, typed name, 14-day grace), audit log viewer (admin+). Empty/loading/error as per section 2.

### 3.8 Billing and usage (placeholder)

v1 shows current-period usage per metric (messages by channel, call minutes, LLM tokens, contacts) from the usage meter, plan "Free during onboarding", and a disabled "Upgrade" with "Billing is not enabled yet". Owner sees it; viewer sees usage only. *Empty:* zeros. *Error:* "Usage is delayed" with last updated time. No payment data is collected in v1.

### 3.9 Auth screens (outside the shell)

Log in / sign up (email entry then code or link), verify, create workspace, accept invite, choose workspace. Detailed in `MULTI-TENANCY-AND-ONBOARDING.md`.

## 4. Today, Dashboard and Details: where did they go?

- "Today" becomes the empty/populated state of **Chat** (needs-you block, drafts waiting, pause state, three numbers).
- "Details" (funnel, per-step conversion, cost per meeting, errors, policy blocks; `GET /admin/dashboard`, `src/ops/analytics.ts`) becomes **a report view in canvas** reachable from chat ("how did this week go?") and from the command palette ("Reports"). It is not in the rail in v1.
- The analyst chat (`POST /admin/analyst`) is subsumed by the assistant.

## 5. Generative UI blocks the chat must render

Each block is a typed message part: `{ type, id, props }` (wire format per the harness pick in `docs/research/chat-harness-oss.md`). Blocks must render from stored history (reload-safe), be accessible by keyboard, and degrade to a text summary when the block type is unknown (old client, new server).

| # | Block | Props (minimum) | Interactions | Notes |
|---|---|---|---|---|
| 5.1 | **Lead / contact table** | columns, rows (max 25 inline), total, filter description, `viewAllRoute` | sort, select rows, "Open in Contacts", row click opens contact; bulk action buttons produce a proposal | Never exposes more than the role may see. Phone shown masked for viewer. |
| 5.2 | **Approval card** | `approvalId`, contact, channel, draft (subject/body), why the AI wrote it, policy status, expiry/stale marker | Approve, Edit then approve, Discard; shows honest outcome (sent / recorded in test mode / held back and why) | Wraps `GET/POST /admin/approvals`. Decision runs only on user click and is re-checked by the gate at that moment. Also used for invites, imports, workflow publish, settings change. |
| 5.3 | **Campaign plan** | audience (count, filter, consent mix, DND matches), sequence (steps, channels, delays, send windows), estimated cost and days, risks and blockers | Approve plan (creates workflow + enrols), Edit in builder, Change audience, Discard | The model fills it from `propose_campaign`; blockers (e.g. 40 contacts have no consent) are shown first, in red. |
| 5.4 | **Call transcript** | call id, contact, direction, duration, answered, outcome and intent, lines (speaker, text, ts), AI summary | Expand, copy, jump to contact, "Mark meeting booked" | No audio (recordings are not stored; `docs/UI-REDESIGN.md`). |
| 5.5 | **Chart** | type (line, bar, funnel), series, range, caption | Change range, open full report, download CSV | Funnel numbers and cost per meeting from `buildReport`/dashboard. Tabular fallback for screen readers. |
| 5.6 | **Setup checklist** | items (id, title, state done/needs setup/blocked, one-line why, CTA), progress | CTA runs the step inline (opens a connection card) or navigates; collapse when complete | Items come from the platform plus each pack. Drives day 0. |
| 5.7 | **Workflow preview** | name, trigger, ordered steps with channel icons, waits, conditions, simulation result (what each step does, blocked by what) | Publish, Edit in builder, Simulate again, Discard | Read-only mini diagram. |
| 5.8 | **Handoff / Needs-you list** | cards: contact, why, last message, deferred ack | Reply, Book meeting, Resume automation, Close, DNC | Same actions as `POST /admin/handoffs/:id/resolve`. |
| 5.9 | **Import preview** | file name, rows, accepted, skipped with reasons, DND matches, consent chosen | Confirm import (approval), Change consent, Download rejected rows | Required step before any bulk write. |
| 5.10 | **Confirmation card (typed)** | what is being lowered/changed, what it exposes, required phrase | Type phrase to confirm | Used only for safety changes, delete workspace, ownership transfer. |
| 5.11 | **Connection card** | channel, fields or QR, test button, status | Save, Test, Disconnect | Secrets are entered here, in a password-type field, and never echoed into the transcript or the model context. |

Secrets rule: a connection card posts directly to the settings API; the model sees only "WhatsApp connected" afterwards.

## 6. Reconciliation with the research doc

`docs/research/gtm-ui-landscape.md` did not exist when this spec was first written; a reconciliation section is appended at the end of this file when it does (see section 7).

## 7. Reconciliation notes

As of 2026-11-25 (end of the PM pass) `docs/research/gtm-ui-landscape.md` still did not exist, so no differences could be cited. Reconciliation is owed: when Researcher A's file lands, PM compares its recommended IA with sections 1 and 3 here and records each difference as "research says X, spec says Y, resolved as Z". Until then the IA is based on `docs/UI-REDESIGN.md` and the brief (Chat, Conversations, Workflows, Contacts, Configurations, Team, Settings).
