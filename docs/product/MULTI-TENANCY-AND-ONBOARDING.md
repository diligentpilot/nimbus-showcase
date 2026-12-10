# Multi-tenancy and onboarding

Owner: PM. Date: 2026-11-25. Implementation owners: Backend 1 (`src/auth/*`, `src/tenancy/*`, `src/migrations/*`, `src/settings/*`), Backend 2 (`src/api/*`), frontend (`web/*`).

## 0. What exists today (so this matches reality)

- Only `leads` has `tenant_id text NOT NULL DEFAULT 'default'` (`src/schema.sql`). `events`, `suppression`, `dnd_numbers`, `wakeups`, `approvals`, `bookings`, `research_cache`, `handoffs`, `deferred_sends`, `settings`, `settings_audit`, `playbook_versions` are global. `suppression.identifier` and `dnd_numbers.phone` are primary keys, so one tenant's STOP would suppress another's contact today.
- Auth is one `ADMIN_TOKEN` bearer on `/admin/*` (`src/server.ts`). Pause state is a single in-memory `state.paused`.
- Settings are one set per server with env fallback (`src/settings/config.ts`: saved, then server env, then default). Secrets are AES-256-GCM with `SETTINGS_ENCRYPTION_KEY`, key name as AAD.
- Webhook routes are global and authenticated by shared secrets: `/webhooks/whatsapp`, `/webhooks/email`, `/webhooks/emailingagents`, `/webhooks/voice`, `/webhooks/sarvam`, `/voice-tools/<secret>/...`, `/webhooks/calcom`, `/webhooks/leads`, `/webhooks/meta-leads`, `/unsubscribe` (`src/server.ts`).
- One engine, one wakeup timer (5 s), one Baileys session, one adapter set (`Engine.applyRuntime`).
- Postgres on the GCP VM, PGlite for local (`src/db.ts`). PGlite is single-process, so multi-tenant production runs on Postgres.

## 1. Decisions (opinionated)

| Decision | Choice | Why |
|---|---|---|
| Tenancy model | Shared database, `workspace_id` on every tenant table, enforced in a repository layer, optional Postgres row-level security as defence in depth | Two clients now, tens later; schema-per-tenant or DB-per-tenant is heavy on 1 GB VM and on migrations. |
| Default sign-in | **Email one-time code that also works as a magic link** (6 digits, 10 minutes, one use, rate limited). Google sign-in is the first fast-follow. Passwords are not in v1. | See 2. |
| Engine | One process, **per-workspace engine instance** created lazily from a workspace runtime (settings, adapters, policy, paused flag), one shared scheduler tick that fans out over active workspaces | Keeps the single-timer simplicity; isolates failures per workspace. |
| Request context | `{ workspaceId, userId, role }` from the session; never taken from the request body | Matches `docs/team/BRIEF.md` shared interface. |
| API | `/api/v1/*`, session cookie (browser) or bearer API key (later) | Legacy `/admin/*` untouched. |

## 2. Sign up and log in

**Default: email code / magic link. Justification:**
1. Our users are owners with a phone and an inbox, often on Gmail but also on business domains and Yahoo/Outlook; magic link works for all, Google-only would lock some out.
2. It verifies the email in the same step (no separate verification flow), the single biggest drop-off in password sign-ups.
3. No password storage, no reset flow, no credential stuffing surface. We are a small team; less security surface wins.
4. A 6-digit code works when the owner reads the email on a different device than the one signed in; the link is a convenience on the same device.
Cost: needs a reliable transactional email sender for the *platform* (not the workspace's outreach domain). Use a separate sending identity, e.g. Resend on a platform domain (`auth@<platform domain>`), never the customer's outreach mailbox. Deliverability to Indian providers must be tested before launch (QA checklist).

Flows:
- **Sign up** = log in with an unknown email. Enter email, receive code, enter code, land on "Create your workspace". New user record created `email_verified_at = now` on first successful code.
- **Log in**: email, code or link, session cookie. Session 30 days sliding, `HttpOnly`, `Secure`, `SameSite=Lax`; session rows in DB (revocable; "sign out everywhere" in user menu).
- **Abuse controls:** 5 code requests per email per hour, 10 per IP per hour, 5 wrong codes then the code is burned; the response never reveals whether an email exists; codes stored hashed.
- **Google sign-in (fast-follow, M6):** same user table keyed by verified email; first Google sign-in with an existing email links by verified email only.
- **Legacy token:** `ADMIN_TOKEN` maps to a synthetic user `legacy-admin` who is owner of workspace `default` (BRIEF rule 6). Removed only when the lead says so.
- **Not in v1:** passwords, SSO/SAML, MFA (the email code is the second factor of nothing; flagged for later), phone OTP login.

Pages (outside the shell): `/login`, `/login/verify`, `/signup/workspace`, `/invite/:token`, `/choose-workspace`.

## 3. Data model (what Backend 1 builds; names are the contract)

```
users(id, email unique lower, name, email_verified_at, created_at, last_login_at)
sessions(id, user_id, token_hash, expires_at, created_at, ip, user_agent, revoked_at)
login_codes(id, email, code_hash, expires_at, attempts, used_at)
workspaces(id, slug unique, name, timezone default 'Asia/Kolkata', mode 'dry_run'|'shadow'|'assisted'|'autonomous', pack_ids text[] default '{gtm}', status 'active'|'pending_delete', delete_after, created_at)
memberships(workspace_id, user_id, role 'owner'|'admin'|'member'|'viewer', created_at, PK(workspace_id,user_id))
invites(id, workspace_id, email, role, token_hash, invited_by, expires_at, accepted_at, revoked_at)
api_keys(id, workspace_id, name, key_hash, role, created_by, last_used_at, revoked_at)   -- later
audit_log(id, workspace_id, user_id, source 'user'|'assistant'|'engine'|'system', action, target, meta jsonb(redacted), ts)
usage_events(id, workspace_id, ts, metric, qty, meta)
```

Tenant scoping of existing tables: add `workspace_id text NOT NULL` to `leads` (rename from `tenant_id`; copy values `default` -> `default`), `events` (denormalised for query speed, filled from lead), `approvals`, `bookings`, `handoffs`, `deferred_sends`, `wakeups`, `settings` (PK becomes `(workspace_id,key)`), `settings_audit`, `playbook_versions`, `research_cache` (key `(workspace_id, domain)`; global sharing of public website briefs is acceptable later but not v1), `suppression` (PK `(workspace_id, identifier)`), `dnd_numbers` (PK `(workspace_id, phone)`; see decision below).

**Decision on suppression and DND across workspaces:** STOP is per workspace in v1 (a person who unsubscribes from business A has not opted out of business B). The **national DND registry is public law-level data**, so a platform-level `dnd_numbers_global` table can be added later as a shared extra check; v1 keeps it per workspace to avoid us holding a cross-customer phone list. Open question Q9.

New tables for packs, chat and workflows (owned by Backend 2/AI engineer) all carry `workspace_id`: `chat_threads`, `chat_messages`, `workflows`, `workflow_runs`, `assistant_memory`.

Enforcement rules (acceptance in `MILESTONES.md` M1):
1. No raw SQL against tenant tables outside the repository layer in `src/tenancy/*`; a lint/test greps for it.
2. A generated test calls every `/api/v1` route as user of workspace B with workspace A ids and asserts 404 (not 403, to avoid existence leaks).
3. Background jobs (wakeups, deferred sends, runners) take `workspaceId` explicitly; a job without one fails closed.

## 4. Roles and permissions matrix

| Capability | Owner | Admin | Member | Viewer |
|---|---|---|---|---|
| See chat, conversations, contacts, reports | yes | yes | yes | yes (phones masked) |
| Use assistant read tools | yes | yes | yes | yes (read tools only) |
| Use assistant propose tools | yes | yes | yes | no |
| Approve/reject drafts, reply as human, take over, resolve handoffs | yes | yes | yes | no |
| Add/import contacts, mark DNC, enrol in workflow | yes | yes | yes | no |
| Delete contacts | yes | yes | no | no |
| Create/edit workflow drafts | yes | yes | yes | no |
| Publish/pause workflows | yes | yes | no | no |
| Pause/resume outreach (kill switch) | yes | yes | yes | no |
| Edit playbook | yes | yes | no (propose only) | no |
| Connect channels, edit integrations, secrets (write-only) | yes | yes | no | no |
| Read secrets | nobody (write-only; masked "last 4") | | | |
| Safety: lower (approval off, cold WhatsApp, auto-first-touch), widen nothing past legal default | yes (typed confirmation) | no | no | no |
| Change rollout rung (dry run to shadow to assisted to autonomous) | yes | no | no | no |
| Invite/remove members, change roles (not owners) | yes | yes | no | no |
| Transfer ownership, delete workspace, export all data | yes | no | no | no |
| View audit log | yes | yes | no | no |
| View usage and billing | yes | usage only | no | usage only |

Rules: at least one owner always exists; owners can be multiple; the last owner cannot leave. The kill switch is open to members on purpose (safety asymmetry: stopping is always easy, starting is not). The assistant acts with the *caller's* role, never higher; tools carry a `minRole` and are filtered server-side.

## 5. Workspace creation and switcher

- Create workspace: name (required), timezone (default `Asia/Kolkata`), what you do (free text, seeds the playbook questionnaire), pack = GTM preselected. Slug generated, editable once. Creator becomes owner. New workspace `mode=dry_run`, `APPROVAL_MODE=all`, all channels dry-run, contact window 9 to 21.
- A user can belong to many workspaces; the switcher in the rail top lists them with role and a "Create workspace" item. Last-used workspace is remembered per user; the URL includes the workspace slug so links shared between teammates work (`/w/<slug>/...`). Switching clears chat context client-side; the server never trusts the slug alone and checks membership.
- Free-tier limits at launch (configurable): 3 workspaces per user, 5 members per workspace, 1,000 contacts, send caps as per safety defaults. Limits exist to protect the shared VM and sender reputation, not to bill.

## 6. Invites

Owner/admin enters email and role. Platform emails a link `/invite/<token>` (7 days, single use, hashed). Opening it: if logged in with the same email, join; otherwise normal email-code login then join; if the invited email differs from the logged-in one, the invitee must log in with the invited address. Invite states: pending, accepted, expired, revoked. Re-inviting a pending address refreshes the token. Invites to a viewer/member do not require approval; invites as admin require the owner. Assistant can propose an invite (approval card) but never creates one by itself.

## 7. Per-workspace secrets, channels, webhooks

- **Secrets** stay AES-256-GCM `v1:` blobs. Change: AAD binds `workspace_id + key name`, and a per-workspace data key is derived from `SETTINGS_ENCRYPTION_KEY` with HKDF(`workspace_id`) so a leaked blob from one workspace cannot be pasted into another. Secrets are write-only through the API ("saved, last 4"). The assistant context never contains secret values.
- **Config resolution** becomes: workspace saved, then platform default, then (legacy `default` workspace only) server env. A *new* workspace must **never inherit the server's env keys** (e.g. the operator's Resend or Bolna keys) silently; otherwise a new tenant would send as us. New workspaces start with every channel dry-run until they connect their own or Prakhar explicitly enables a "managed channel" for them.
- **Webhooks need a workspace identity.** Today they are global with shared secrets. v1: URLs become `/webhooks/<workspaceId>/whatsapp|email|emailingagents|voice|sarvam|calcom|leads|meta-leads` and `/voice-tools/<workspaceId>/<secret>/...`; the secret is per workspace. Old global URLs keep routing to workspace `default`. `/unsubscribe` links already carry a signed token (`UNSUBSCRIBE_SECRET`); the token payload gains `workspaceId`. Meta Cloud WhatsApp (one app, many numbers) routes by `phone_number_id` mapped to a workspace.
- **Baileys (linked phone):** one auth dir per workspace (`BAILEYS_AUTH_DIR/<workspaceId>`), limited by RAM; cap at 3 live sessions on the current VM; Cloud API recommended for self-serve (Q6).
- **Per-workspace engine and pause:** `state.paused` becomes workspace state in DB. The shared 5 s tick iterates active workspaces with a per-workspace lock; one workspace's error or slow LLM call must not delay another (acceptance test in M1).
- **Sender identity and voice:** each workspace has its own `COMPANY_NAME`, `SENDER_NAME`, voice agent id, number.
- **Shared platform LLM key:** Gemini key is platform level (stays env, "not changeable live" per `docs/START-HERE.md`); usage is metered per workspace and capped (token budget) to protect cost.

## 8. Day 0: what a new workspace sees

Chat opens with the **setup checklist block** and a first assistant message ("Welcome. I will get you ready in about 15 minutes. Nothing will be sent to anyone until you say so."). Items, in order, each completable from chat or the Configurations page:

1. **Tell me about your business.** 6 questions (what you sell, who buys, tone, languages, one proof point, what a good lead looks like) become the first playbook (`propose_playbook_edit` approval card). Done when a playbook version exists.
2. **Connect email.** Connection card; Test email to yourself. Done when test succeeds.
3. **Connect WhatsApp.** Pair or Meta credentials; test message to yourself. Optional but recommended.
4. **Connect calls.** Voice provider; Test call to your own number. Optional.
5. **Add your first contacts.** Import CSV (with consent choice and DND list) or "add 3 test contacts yourself". Done when at least 1 contact exists.
6. **Booking link.** Cal.com or "I will book by hand".
7. **Review safety.** Shows the defaults (approval on, 9 to 9, cold WhatsApp off); one "Looks right" click records acknowledgement.
8. **Invite a teammate** (optional).
9. **Run a dry-run campaign.** Assistant proposes a campaign on test contacts, you see recorded-not-sent messages. Done when one dry-run approval has been decided.

The workspace stays in Dry run until step 9 is done and the owner moves the rung. The checklist is data from platform + GTM pack manifests.

## 9. Data export and delete

- **Export (owner):** `Settings > Export data` creates a zip (contacts CSV, conversations JSON, events JSON, approvals, workflows, playbook versions, audit log; secrets excluded) prepared asynchronously, emailed as a signed link valid 24 h. Logged in audit. Also available per contact (DPDP data-access requests).
- **Delete contact (admin+):** hard-deletes the contact and its events, approvals, bookings, handoffs; **keeps** the suppression entry (identifier hash only if the contact had opted out, because deleting it would permit re-contact; documented in the delete dialog). Reuses "delete leads on request" from `docs/RUNBOOK.md` section 7.
- **Delete workspace (owner):** typed workspace name; workspace goes `pending_delete`, all engine activity stops immediately, Baileys session logged out, secrets wiped at once; data hard-deleted after 14 days unless the owner restores; owner gets an email at start and at 24 h before. Backups age out per retention (retention 30 days by default, stated in the dialog).
- **Delete account:** blocked while the user is the sole owner of any workspace.

## 10. Migration of the existing deployment into workspace `default`

Goal: zero downtime for the current operator flow and zero data loss.

1. Backup first (`pg_dump`; PGlite directory copy); the pre-team backup tarball exists (`~/GTM-Agents-backups/gtm-agents-pre-team-2026-11-25.tgz`).
2. Migration `00N_workspaces` (Backend 1, `src/migrations/*`, idempotent, runs in the same boot path as `schema.sql`): create the new tables; insert workspace `default` (`mode` set from current `APPROVAL_MODE` and channel liveness) and user `legacy-admin` as owner; add `workspace_id` to every tenant table with default `'default'`, backfill, then `NOT NULL`, then new composite PKs/indexes; copy `leads.tenant_id` to `workspace_id`.
3. Copy current effective settings (saved plus env-derived non-secret values) into workspace `default` rows; re-encrypt saved secrets with the derived per-workspace key (read old, write new, in one transaction; if `SETTINGS_ENCRYPTION_KEY` is missing, skip and report).
4. Legacy requests with `ADMIN_TOKEN` resolve context `{ workspaceId: 'default', userId: 'legacy-admin', role: 'owner' }`. All old routes and webhook URLs keep working.
5. Verification gate before release: row counts per table equal before and after; per-lead event counts equal; `GET /admin/report` output equal before and after (byte-compare JSON); all existing vitest green; the wakeup tick fires for `default`.
6. Rollback: restore the backup; the migration only adds columns/tables except PK changes, which run last and are the only non-trivially reversible part, hence the backup requirement.

## 11. Onboarding path for the two launch clients

Constraint: the clients are needed "very soon", multi-tenancy is not. Two paths; PM recommends **Path A then convert**.

**Path A (recommended): interim isolation, then convert.**
- *Now:* each client gets their **own legacy deployment** (own VM or own container + own Postgres database + own `.env.production` + own `ADMIN_TOKEN` and sslip.io/real domain), using `deploy/deploy.sh` and the existing runbook. Zero shared data, zero multi-tenant risk. Cost: two small VMs and manual ops. They start on dry-run immediately.
- *At M3:* once the multi-tenant stack passes the isolation gate, **import each client's database into a new workspace** (script: dump their leads, events, approvals, handoffs, settings, playbook; load with a fresh `workspace_id`), re-point webhooks to the workspace URLs, invite the owner by email, retire the interim deployment after a week in parallel in dry-run comparison. Their suppression and DND data move with them (mandatory; never start a client without it).

**Path B:** wait for M3 and onboard directly into workspaces. Only if the client dates allow; otherwise we risk a rushed launch.

**Exact steps per client (either path, new stack):**
1. Prakhar creates the workspace for the client ("Owner invite" with their email; the client does not self-sign-up for the first launch). Role: client owner; Prakhar added as `admin` (support access, visible in Team, removable by the client).
2. 30-minute call: fill the playbook questionnaire together; collect consent source and DND scrub of their list (`docs/RUNBOOK.md` section 2 and 7).
3. Connect their channels with *their* credentials (email domain, WhatsApp number, voice). Test each to the owner's own phone and inbox. Mode: Dry run.
4. Import 20 to 30 leads with honest consent values and the DND list. Assistant proposes the campaign; the owner reviews in dry-run for 1 to 2 days.
5. Go to Shadow (approvals on, live): week 1. Daily 10-minute review with the client; log rejections and tune the playbook.
6. Assisted then Autonomous only when the exit criteria in `MILESTONES.md` "Go-live checklist" are met and the client owner types the confirmation.
7. Weekly check-in; export of a weekly report from the assistant.

Clients on their own deployments before M3 follow steps 2 to 6 identically using `/app/` and Setup.
