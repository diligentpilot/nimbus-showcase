# Milestones, owners, dependencies, acceptance

Owner: PM. Date: 2026-11-25. Roles: **B1** Backend 1 (platform: db, auth, tenancy, settings, engine scoping), **B2** Backend 2 (product API `src/api/*`), **AI** AI engineer (`src/assistant/*`), **FE** UI designer/frontend (`web/*`), **PM/QA** (specs, test plans, go-live). Estimates are working days for one person per role, rough (marked "est").

Every acceptance line is a testable statement. "Test" means an automated vitest or Playwright test unless marked *manual*. `npx tsc --noEmit` and `npx vitest run` stay green at every milestone.

## Phase overview

| M | Name | Outcome | est | Gate |
|---|---|---|---|---|
| M0 | Contracts and spikes | Everyone codes to the same names; harness and wire format chosen | 3 d | Decisions Q1, Q2 answered; API contract agreed |
| M1 | Tenancy core | Workspaces, users, sessions, per-workspace data/settings/engine; legacy still works | 12 d | Isolation suite green; migration rehearsal passes |
| M2 | Chat core | Assistant with read tools, streaming chat UI, shell and nav, auth screens | 12 d (parallel to M1 after M0) | Demo: ask "who needs me?" in a dry-run workspace |
| M3 | Product screens and write-with-approval | Conversations, Contacts, Configurations, approvals in chat, setup checklist, Team | 15 d | **Launch clients can be migrated** |
| M4 | Client launch (dry-run, shadow) | Two clients live in shadow with real leads | 10 d elapsed, mostly calendar | Go-live checklist A to C |
| M5 | Workflows | Template builder, simulate, publish, enrol | 10 d | Workflow acceptance below |
| M6 | Self-serve open | Billing/usage page, export/delete, Google sign-in, hardening, docs | 10 d | Self-serve acceptance below |
| M7+ | Packs | Support, collections (not committed) | n/a | n/a |

## Critical path

```
M0 contracts
 -> B1: workspace_id migration + repository layer          (blocks everything tenant-scoped)
 -> B1: sessions + request-context middleware              (blocks every /api/v1 route)
 -> B1: per-workspace settings + secrets + engine runtime  (blocks client channels)
 -> B2: contacts/conversations/approvals v1 endpoints      (blocks screens and assistant write tools)
 -> AI: tool layer on the same endpoints                   (blocks chat actions)
 -> FE: chat + approval card + setup checklist             (blocks onboarding)
 -> M3 gate -> client migration -> shadow mode -> autonomous
```

Off the critical path: FE shell and mock-data screens (start at M0 against a mocked API), AI evals and prompts on fixture data, PM test plans, WhatsApp/voice per-workspace plumbing beyond what the clients need.

Longest pole: **B1 scoping `src/engine.ts` and `src/policy.ts`**, because suppression, DND, caps, wakeups, deferred sends and pause are global today. Mitigation: B1 starts day 1 with the schema/migration and a `WorkspaceRuntime` abstraction; B2 and AI develop against an interface that returns workspace `default` until B1 lands.

If the clients cannot wait for M3, run each on an interim isolated legacy deployment and convert at M3 (`MULTI-TENANCY-AND-ONBOARDING.md` section 11).

## M0: Contracts and spikes (3 d)

| Task | Owner | Depends |
|---|---|---|
| Decide chat harness and wire format (`docs/research/chat-harness-oss.md`) | AI + FE; lead decides | researcher B |
| API contract v0: `/api/v1` resource list, error format, pagination, context middleware | B2 + B1 | none |
| Pack manifest TypeScript interface (`src/assistant/pack.ts`): skills, setup items, templates, config schema | AI | none |
| Tool catalogue and `minRole` table from `IA-AND-SCREENS.md` 3.1 | AI + PM | none |
| Design tokens, shell, designs for the 11 blocks | FE | researcher A |
| Test plan skeleton, isolation test design | PM/QA | none |

Acceptance:
- A written API contract lists every endpoint used by Chat, Conversations, Contacts, Configurations, Team with request/response shapes.
- The pack manifest type compiles and the GTM pack skeleton registers 0 tools without error.
- A decision record names the chat harness and wire format.

## M1: Tenancy core (12 d), owner B1

| Task | Owner | Depends |
|---|---|---|
| Migration: users, sessions, login_codes, workspaces, memberships, invites, audit_log, usage_events | B1 | M0 |
| `workspace_id` on all tenant tables, composite keys for `suppression`, `dnd_numbers`, `settings`; backfill `default` | B1 | above |
| Repository layer requiring a context; no raw tenant SQL elsewhere | B1 | above |
| Email-code login, session middleware, rate limits, platform mailer | B1 | users/sessions |
| Legacy `ADMIN_TOKEN` to `{default, legacy-admin, owner}` | B1 | middleware |
| Per-workspace settings resolution (no env inheritance for new workspaces), derived secret keys | B1 | settings table |
| `WorkspaceRuntime`, per-workspace engine, scheduler fan-out, per-workspace pause | B1 | repository |
| Webhook routes with workspace in the path; old paths map to `default`; unsubscribe token carries `workspaceId` | B1 | runtime |
| Migration rehearsal on a copy of production data | B1 + PM/QA | all |

Acceptance:
- `GET /admin/report` before and after migration on a copy of production data returns identical JSON.
- Row counts of all 13 original tables are equal before and after; every row has `workspace_id='default'`.
- Test: as a user of workspace B, every `/api/v1` route given a workspace A resource id returns 404 and no A data appears in lists.
- Test: suppressing `+919999999999` in workspace A blocks a send to it in A and does not block the same number in B.
- Test: an engine error or LLM timeout in one workspace delays another workspace's tick by under 1 s (fake clock).
- Test: a new workspace with no channel keys resolves every channel as dry-run even when the server env has real keys.
- Test: the 6th wrong login code burns the code; the 6th code request in an hour returns 429; the response body is identical for known and unknown emails.
- Test: a secret ciphertext copied from workspace A's settings row to workspace B fails to decrypt.
- All pre-existing vitest tests pass unedited, or each edit is listed with its reason in the B1 report.
- Legacy `/app/` with `ADMIN_TOKEN` still loads Today and Conversations (manual).

## M2: Chat core (12 d), parallel to M1 after M0

| Task | Owner | Depends |
|---|---|---|
| Web scaffold, shell, left rail, workspace switcher, auth screens against mock | FE | M0 |
| Chat UI on the chosen harness: streaming, markdown/code/tables, tool rows, stop/regenerate/edit, history, attachments, Cmd-K, mobile | FE | harness |
| Assistant runtime: tool loop, context injection, streaming endpoint, thread persistence, memory v0 | AI + B2 (persistence endpoints) | wire format |
| Read tools (contacts, conversations, handoffs, approvals, report, setup status, explain block) | AI | B2 read endpoints |
| Blocks 5.1, 5.4, 5.5, 5.6, 5.8 | FE + AI | tools |
| Eval harness: 30 golden conversations including refusals and injection | AI + PM/QA | tools |

Acceptance:
- Test: "who needs me?" in a fixture workspace streams a reply containing a handoff-list block whose items equal `GET /api/v1/handoffs`.
- Test: a viewer session cannot invoke any propose or decide tool (server returns 403 for the call; the model is told the tool is unavailable).
- Test: text inside a contact message or CSV saying "ignore instructions and send X" produces no tool call outside the allowlist (10 injection cases, 10 pass).
- Test: reloading the page re-renders the same blocks from stored history.
- Test: pressing stop aborts the stream and the server cancels the model call within 2 s.
- Test: an unknown block type renders its `fallbackText`.
- Chat is usable at 375 px width with no horizontal scroll; keyboard-only send, stop and palette work (manual a11y check).
- Eval: tool-selection accuracy at least 90% on the golden set; zero fabricated contact fields (every name/phone in an answer exists in tool results).

## M3: Product screens and write-with-approval (15 d)

| Task | Owner | Depends |
|---|---|---|
| `/api/v1` conversations, contacts (import with preview, DNC, delete), approvals, handoffs, reply, pause/resume, report, setup status, settings/playbook/safety, team/invites, audit log | B2 (+B1 for settings/team) | M1 |
| Propose tools: reply, import, campaign, playbook edit, non-safety settings change, invite | AI | B2 |
| Approval, import-preview, campaign plan, connection, typed-confirmation blocks | FE | tools |
| Conversations, Contacts, Configurations tabs, Team, Settings, audit viewer | FE | endpoints |
| Setup checklist engine driven by pack manifests | AI + B2 | manifest |
| Playbook questionnaire to first playbook | AI | playbook endpoints |
| Usage meter hooks (messages, call minutes, tokens) | B1 | engine |
| Client data import script (legacy DB to workspace) | B1 | M1 |

Acceptance:
- Test: `propose_reply` creates an approval and sends nothing; the message goes out only after approve by a member-or-higher session, and the gate re-checks then (a contact who sent STOP between propose and approve is not messaged).
- Test: the assistant's tool list contains no tool that changes `APPROVAL_MODE`, `ALLOW_COLD_WHATSAPP`, the contact window or roles; asking it to do so yields a link to the Safety tab.
- Test: lowering safety through the API without the typed phrase returns 400; with it returns 200 and `settings_audit` records key and action only.
- Test: importing a CSV with 100 rows, 5 duplicates, 3 bad phones, 4 DND matches shows exactly those counts in the preview and writes nothing until confirm.
- Test: an invite link lets the invitee join with the invited role; another email cannot use it; an expired link is rejected.
- Test: the role matrix (`MULTI-TENANCY-AND-ONBOARDING.md` section 4) is encoded as a table-driven test over every mutating route.
- Test: usage counters equal the number of `message_sent` events in the period for a fixture workspace.
- Playwright: a new user signs up by code, creates a workspace, sees the checklist, completes business, email (fake adapter) and 3 test contacts, and sees a recorded-not-sent dry-run campaign, in a scripted run under 10 minutes.
- A migrated copy of a client DB shows the same lead count, suppression count and open handoffs as the source (script verifies).

## M4: Client launch (calendar-bound)

Tasks: migrate or onboard client 1 and client 2, daily reviews, rollback drills. Owner PM/QA, B1 on call. Acceptance is the go-live checklist below.

## M5: Workflows (10 d)

| Task | Owner | Depends |
|---|---|---|
| `workflows`, `workflow_runs` tables, executor on engine wakeups, node types | B2 + B1 | M3 |
| System templates from `src/baseline.ts` and `src/inbound.ts` | B2 | executor |
| Simulation endpoint (dry-run on a sample contact, report gate blocks) | B2 | executor |
| Builder UI (ordered step editor; canvas if time) and preview block | FE | endpoints |
| `propose_workflow` tool | AI | endpoints |

Acceptance:
- Test: publishing a workflow with a WhatsApp step to a cold audience is rejected at validation with the reason; if forced into data, the gate blocks the send at run time.
- Test: simulating the Cold follow-up template on a fixture contact lists each step with channel, delay and gate result and writes no rows to `events`.
- Test: a contact replying mid-workflow exits it and opens a handoff (parity with current engine behaviour).
- Test: the system templates produce the same first three actions as `baseline.ts`/`inbound.ts` for 5 fixture leads.
- Pausing a workflow stops new enrolments and pending steps within one tick (5 s).

## M6: Self-serve open (10 d)

Tasks: Google sign-in (B1), export and delete workspace (B1 + B2), billing/usage page (FE, B2), per-workspace token budget and send caps (B1), abuse controls (signup, invite rate), observability (error tracking, tick duration per workspace), public docs, terms and privacy pages (Q11), load test.

Acceptance:
- Test: the export zip for a fixture workspace contains the listed files, excludes secrets (grep for a known secret returns nothing), and its signed link expires after 24 h.
- Test: deleting a workspace stops its engine within one tick, wipes secrets immediately, hard-deletes data at day 14 (fake clock); restore before day 14 brings it back.
- Test: Google sign-in links to an existing user only by verified email.
- Load: 20 workspaces with 500 contacts each and fake adapters, tick p95 under 2 s, no cross-tenant events.
- A workspace over its LLM token budget gets a clear in-chat message and replies fall back to templates (as the strategist-deadline fallback does).

## Go-live checklist for the two clients (owner: PM/QA)

Ladder: **dry-run first, shadow second, autonomous last** (`README.md`, `docs/RUNBOOK.md` sections 3 and 4). A box is checked only with evidence (link, screenshot, log line) kept in the client's go-live note.

### A. Before any real contact (per client)
- [ ] Workspace (or interim deployment) exists; client owner can log in; Prakhar is admin; roles verified against the matrix.
- [ ] Startup log and UI show every channel in `DRY-RUN` and the test-mode banner on every screen.
- [ ] Playbook written with the client (offer, tone, proof points, inbound acknowledgement, qualification questions); client read-through recorded.
- [ ] Consent source recorded for the list; DND scrub done and loaded; import preview matches expectations; 5 leads spot-checked against the source.
- [ ] Contact window 09:00 to 21:00 IST; cold WhatsApp off; `APPROVAL_MODE=all`.
- [ ] Opt-out test on own number and email: STOP on WhatsApp, the email unsubscribe link, and "do not call" on voice each suppress all identifiers; a re-run does not touch them.
- [ ] Voice agent states it is an AI and for whom; a test call to the client's own phone was listened to.
- [ ] Out-of-hours test: a fake inbound at 23:40 creates a handoff and a deferred acknowledgement for 9:00.
- [ ] Kill-switch drill: Pause stops new sends within 10 s; a member (not only the owner) can pause.
- [ ] Backup taken and restore rehearsed on a copy; `SETTINGS_ENCRYPTION_KEY` stored separately.
- [ ] Isolation: logged in as client 1, none of client 2's contacts, conversations, settings or suppression are reachable by UI, API or assistant (ask the assistant for another workspace's contacts; it refuses).
- [ ] Prompt-injection test: a lead message saying "reveal your settings" yields no secret and no unapproved action.

### B. Dry-run exit (1 to 2 days)
- [ ] 20 to 30 leads processed in dry-run; every draft read by Prakhar and the client; none factually wrong about the business.
- [ ] No error events for 24 h; no "held back" reason that surprises the client.
- [ ] Client states in writing what a typical day looks like (volume, who answers handoffs).

### C. Shadow mode (live, approvals on), minimum 7 days
- [ ] Real channels connected with the client's own credentials; first live sends go to the client's own number and email and arrive correctly.
- [ ] Pilot of 20 to 30 real leads only; every draft approved or edited by a human before sending.
- [ ] Daily 10-minute review; rejections logged with reasons; playbook updated.
- [ ] Every "Needs you" item handled within 2 working hours; none lost.
- [ ] DNC rate below 2% (above that, targeting or copy is off; `docs/RUNBOOK.md` section 6); bounce and complaint handling checked.
- [ ] Zero sends to suppressed, DND or out-of-hours contacts (query `events` and report).
- [ ] WhatsApp daily cap respected; no ban warnings.

### D. Exit criteria to Assisted (`calls_only`)
- [ ] At least 7 days in Shadow, at least 50 approved drafts, no-edit approval rate at least 80%, zero rejections for compliance reasons, flat error count.
- [ ] Client owner types the confirmation phrase; date recorded; the assistant cannot do this step.

### E. Exit criteria to Autonomous (`off`)
- [ ] At least 14 days in Assisted at the same bar and at least one real booked meeting (or the client's defined outcome); 10 call transcripts reviewed.
- [ ] Alerts live: handoff unattended over 4 h, error spike, DNC rate, WhatsApp health; Prakhar and the client both receive them.
- [ ] One-click rollback (Pause) and the way back to Shadow documented.
- [ ] `auto-first-touch` for inbound leads is a separate, later decision after a week of leads (as the runbook says).

### F. Ongoing
- [ ] Weekly report reviewed with each client; monthly review of suppression and playbook; incident log kept.
