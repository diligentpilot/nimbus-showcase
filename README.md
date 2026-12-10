# Nimbus

> Public showcase copy of Nimbus, a multi-tenant AI outreach platform. Code and tests are real; deployment files, internal notes and customer data are left out. It runs entirely on fakes: no keys, no real messages.

**What it shows**
- Agents that only *propose* actions, and one policy layer that decides what is allowed (consent, do-not-disturb, calling hours, touch caps).
- Multi-tenant design: every query on workspace data is scoped by workspace id, with an isolation test suite (`npm run test:isolation`).
- An assistant evaluated against a scored scenario bar (`npm run test:bar`).
- Usage metered and charged in credits.
- A React operator app in `/web`.

**Try it (about two minutes)**
```bash
npm install && (cd web && npm install)
npx tsc --noEmit
npx vitest run
```

Licensed under PolyForm Noncommercial 1.0.0 (see `LICENSE`). The original project README follows.

---

# GTM Agents

Autonomous B2B outreach engine for India. It takes a lead list, runs a multi-channel cadence (email, WhatsApp, voice) with LLM agents that only *propose* actions, and a policy layer that decides what is actually allowed. Replies are triaged, opt-outs are honoured instantly, and bookings land via Cal.com or the voice agent.

## Quick start (dry-run, nothing is sent)

```bash
npm install
cp .env.example .env     # leave all channel keys empty
export ADMIN_TOKEN=dev APPROVAL_MODE=all DATABASE_PATH=memory
npx tsx src/server.ts    # prints a loud DRY-RUN warning per channel without keys
curl -H 'authorization: Bearer dev' localhost:8080/admin/report
npx vitest run && npx tsc --noEmit
```

Import leads: `npx tsx src/cli/import.ts leads.csv --consent cold --dnd dnd.csv` (stop the server first when using a file-based `DATABASE_PATH`, PGlite allows one process), or `POST /admin/leads/import` with a CSV body. Report: `npx tsx src/cli/report.ts`.

## Operator web UI

Open `/app/` and sign in with `ADMIN_TOKEN`: see who needs you on Today, read and reply in Conversations (WhatsApp, email and calls in one thread, approve drafts there), add leads, finish Setup (WhatsApp QR, test email), pause/resume, and open Details for the numbers and the AI analyst. See `docs/UI.md`.

## Conversations and "Needs you"

When a lead replies, the agent answers right away (a conversational fast-lane skips the 20-minute/20-hour same-channel spacing and the daily touch cap for a reply to a message the lead just sent; calling hours, suppression/DND, total-touch cap, the WhatsApp throttle and a cap of `CONVERSATION_MAX_REPLIES_24H` replies per lead per 24h, default 6, still apply). If a person is needed (a price, a time to confirm, anything outside the playbook) the agent sends a short acknowledgement and opens ONE human handoff; that lead's automation is paused and it shows on the **Needs you** page (nav badge) until you reply, resume, mark booked, close or mark do-not-contact. A lead who replied with interest is never auto-closed: a `complete` becomes a handoff. See `docs/UI.md` and `docs/RUNBOOK.md`.

## Inbound speed-to-lead

Leads from Meta ads, Google forms and website forms are called within seconds, acknowledged on WhatsApp/email, qualified on the call and booked with the founder: `POST /webhooks/leads`, `GET|POST /webhooks/meta-leads`, `INBOUND_AUTO_FIRST_TOUCH`. See `docs/SPEED-TO-LEAD.md`.

## Architecture

1. `src/types.ts` shared types; agents emit `Action`s only.
2. `src/engine.ts` the loop: wakeup -> context -> strategist -> actions -> policy -> (approval) -> adapter.
3. `src/policy.ts` the single gate: DNC/suppression, DND registry, consent, contact window, touch caps, the conversational fast-lane.
   `src/conversation.ts` helpers for "has the lead written and are we still owing an answer".
4. `src/baseline.ts` default cadence and fallback if the LLM fails.
5. `src/agents/*` + `src/llm/*` Gemini strategist, triage, writer.
6. `src/channels/*` email (Resend, or emailingagents with `EMAIL_PROVIDER=emailingagents`, see `docs/EMAILINGAGENTS.md`), WhatsApp (Meta Cloud), voice (Bolna), plus a fake adapter.
7. `src/server.ts` plain `node:http`: webhooks, `/unsubscribe`, admin API, 5s wakeup timer.
   `src/inbound.ts` deterministic inbound cadence; `src/ops/leads-intake.ts`, `src/ops/meta-leads.ts` lead intake.
8. `src/ops/*` Cal.com webhook, Telegram approvals, analytics.
9. `src/cli/*` lead import and report.
10. `src/db.ts` + `schema.sql` PGlite now, Postgres-compatible SQL.

## Routes

`POST /webhooks/leads`, `GET/POST /webhooks/meta-leads` (404 unless configured), `GET/POST /webhooks/whatsapp`, `POST /webhooks/email`, `POST /webhooks/emailingagents` (503 unless `EA_WEBHOOK_SECRET`; only with `EMAIL_PROVIDER=emailingagents`), `POST /webhooks/voice`, `POST /webhooks/calcom`, `GET|POST /unsubscribe`, `POST /voice-tools/{book_slot,trigger_dnc}`, `GET /health`. Admin (bearer `ADMIN_TOKEN`): `GET /admin/leads`, `GET /admin/leads/:id`, `POST /admin/leads/import?consent=`, `POST /admin/dnd`, `GET /admin/approvals`, `POST /admin/approvals/:id/approve|reject`, `GET /admin/report`, `POST /admin/pause|resume`, `POST /admin/leads/intake` (test lead), `GET /admin/handoffs`, `POST /admin/handoffs/:leadId/resolve {resolution: resume|booked|closed|dnc, note?, startsAt?}`, `POST /admin/leads/:id/reply {channel, subject?, body}`.

## Shadow-mode rollout

1. **Dry-run**: no keys, fake adapters; check imports and the cadence.
2. **Shadow** (`APPROVAL_MODE=all`, real keys): the engine decides and drafts, nothing leaves until a human approves in Telegram or `/admin/approvals`. Run for several days; compare drafts to what you would send; edit with `/edit`.
3. **Calls gated** (`calls_only`): messages go automatically, calls still need a tap. Needs a low error rate and zero compliance misses.
4. **Autonomous** (`off`): only after a clean review period, with the report and the kill switch watched daily.

See `docs/RUNBOOK.md` for operations and the compliance checklist.

Before the first message each lead's company is researched from its public website (`RESEARCH_MODE`, default `web`; see `docs/RESEARCH.md` for sources, privacy rules and how to turn it off).

## Editable setup (no restart)
Operators can paste keys and edit settings in the browser (**Setup**), including the playbook. Saved settings are stored in the database (secrets AES-256-GCM encrypted with `SETTINGS_ENCRYPTION_KEY`), override the server environment, and apply live: email, calling and WhatsApp connections are rebuilt, safety settings and names apply to the next action. See `docs/START-HERE.md`, `docs/RUNBOOK.md` and `docs/CONTRACTS.md`.
