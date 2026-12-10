# Operator web UI

Four screens and one secondary page. Plain HTML, CSS and JavaScript in `ui/` (no framework, no CDN, no build step). Design notes: `docs/UI-REDESIGN.md`.

## Logging in
Open `https://YOUR-DOMAIN/app/` (locally `http://localhost:8080/app/`). Enter the `ADMIN_TOKEN` from the server settings. The token stays in this browser tab only (sessionStorage) and is sent as `Authorization: Bearer`. The page is public; all data comes from token-protected `/admin/*` routes. No cookies. Sidebar on a laptop, a top row on a phone. **Sign out** is in the sidebar.

A yellow banner shows on every screen while any channel is in test mode (messages and calls are recorded, never sent), with a **Finish setup** link.

## The screens
| Screen | What it does |
|---|---|
| **Today** | The home page. Shows whether outreach is running or paused (quiet button to change it), three numbers (new leads today, people talking now, meetings booked and coming up), **Needs you** (one row per person the AI handed over, with a one-line summary, **Reply** and **Book meeting**), **Meetings coming up** (the next five: name, company, date and time, how it was agreed, each linking to the person), and **Waiting for your OK** (drafts, **Review drafts**). The badge on Today is the number of people who need you. When nothing needs you it says so and when the next check is. A link at the bottom opens Details. |
| **Conversations** | One thread per person, newest first, "Needs you" first. Search by name, company, phone or email; filter All, Needs you, Waiting for OK, Booked, Stopped. The thread merges WhatsApp (bubbles), email (cards), calls (cards with an expandable transcript and the recorded outcome) and quiet system lines (arrived, handed over, held back and why, booked, asked us to stop) in time order. Channel chips never hide system lines. Drafts waiting for approval sit in the thread with **Approve**, **Edit**, **Discard**, and approving tells you the honest result (sent, recorded in test mode, or held back and why). The **About them** card sits under the header: the meeting (date, time in your timezone, how it was agreed, an **Edit** button for the time) and **What we learned** from the latest call (interest chip, rows such as Territory, Works with, Drug licence, GST, Experience, Network, Best time to call, Language, and the notes). Only things we have are shown; there is no calendar, meetings live on the person. List rows show a small Meeting chip with the date. "What we know about them" is the research brief. The reply box has a channel picker that keeps unusable channels visible with the reason (no address, outside the 24-hour WhatsApp window, stopped, a safety rule). **Take over** stops the AI for that person until **Hand back to AI**; sending a reply takes over for you. The "..." menu has Mark meeting booked, Close as not interested, Mark do-not-contact (asks first). |
| **Leads** | Import a CSV (drop it or choose it), say how you know these people in plain words, optionally add a do-not-disturb list, read the result. Sample CSV and column help. **Add one person** (name, phone, email, company, "This person asked to be contacted", off by default). Recent leads, each linking to its conversation. |
| **Setup** | A checklist with a progress bar: Your business, Email, WhatsApp, Calls. Each opens in place with plain status. WhatsApp shows the pairing code and three steps when a scan is needed. Email has **Send test email** (one address you type, only when you click, refused while email is in test mode, 3 per 10 minutes). Calls shows instructions (there is no test-call button yet). Webhook addresses with Copy buttons sit under "For developers". Setup is read-only status: secrets are never shown or edited in the browser. |
| **Details** (from Today, not in the menu) | The numbers behind Today in plain words (how leads move along, cost per meeting, how fast we reach new enquiries, results by channel, which message gets replies, when people reply, meetings, problems and held-back messages) and **Ask a question**, the analyst chat (needs `GEMINI_API_KEY` or Vertex; read-only). |

Old addresses still work and redirect: `#/dashboard` to Details, `#/handoffs` and `#/approvals` to Conversations (filtered), `#/upload` to Leads, `#/whatsapp` and `#/connect` to Setup, `#/ask` to Details, `#/leads/<id>` to the person's conversation.

## Consent choices (what they mean for WhatsApp)
- *They contacted us first* (`inbound`): email, WhatsApp and calls.
- *They're existing customers or contacts* (`existing_contact`): WhatsApp allowed.
- *It's a cold list* (`cold`): WhatsApp off (unless `ALLOW_COLD_WHATSAPP=true`); email and calls only.
A `consent` column in the CSV wins for that row.

## Admin routes (all need the bearer token)
Added for the screens:
- `GET /admin/today` returns `{ paused, dryRun, counts: { newLeadsToday, talkingNow, meetingsUpcoming }, meetings: [{ leadId, name, company, startsAt, source }] (next 5 upcoming by latest booking), needsYou: [{ leadId, name, company, reason, summary, since, lastChannel, tookOver }], drafts: { count, people, first }, needsYouCount, nextAt }`.
- `GET /admin/conversations?status=&channel=&q=&limit=&offset=` (status: needs_you, you, waiting_ok, ai, new, booked, stopped; channel: whatsapp, email, voice; limit at most 100) returns `{ total, counts, conversations: [{ leadId, name, company, phone, email, status, statusLabel, drafts, lastAt, lastChannel, preview, meetingAt }] }` (`meetingAt` is the latest booking's start, or null).
- `GET /admin/conversations/:leadId` returns `{ lead, status, handoff, research, bookings, meeting: { startsAt, source, bookedAt, inPast } | null (latest booking; startsAt null when booked without a time), learned: { interestLevel, summary, notes, budget, timeline, updatedAt } | null (latest call_ended qualification, else the copy on the lead), channels: [{ channel, label, usable, reason, note, testMode, retryAt }], timeline, paused, dryRun, truncated }`. `timeline` is oldest first, at most 300 events, items typed `message | email | call | system | draft` with `at`, `channel`, `direction`, `author` (ai, human, lead, system), `label`, `text`, `dryRun`. Calls carry `answered`, `durationSec`, `transcript: [{ who: ai|lead, text }]`, `outcome`. Emails carry `subject`. Drafts carry `approvalId`, `canEdit`.
- `GET /admin/setup` returns `{ progress, steps, webhooks, publicUrl, testMode }`. Booleans and plain text only, never keys.
- `POST /admin/leads/:id/handoff {reason?}` opens a handoff (default reason "you took over") so the AI stops for that person. 409 if the lead is booked, closed or stopped.
- `POST /admin/leads/:id/meeting {startsAt}` changes the start of that person's latest booking (400 bad date, 404 unknown person, 409 when they have no booking: it never creates one). Adds a quiet line to the thread. Allowed while paused, since it sends nothing.
- `POST /admin/setup/test-email {to}` sends one test email. 409 in test mode, 429 after 3 in 10 minutes.
- `GET /admin/status` also returns `needsYou`.

Already there and used by the screens: `GET /admin/status`, `GET /admin/leads`, `POST /admin/leads/import`, `POST /admin/dnd`, `POST /admin/leads/intake`, `POST /admin/leads/:id/dnc`, `POST /admin/leads/:id/reply`, `GET /admin/handoffs`, `POST /admin/handoffs/:leadId/resolve`, `POST /admin/approvals/:id/approve|reject`, `GET /admin/dashboard`, `GET /admin/whatsapp/status|qr`, `POST /admin/analyst`, `POST /admin/pause|resume`, `GET /admin/report`.

## Two behaviours worth knowing
- While someone is handled by you (a handoff is open) the AI does nothing for that person. A reply from you still passes the stop list, calling hours and daily limits.
- In test mode a reply or an approval is recorded in the thread and marked "Recorded, not sent". Nothing reaches the person.

## Analyst safety
Fixed read-only tools only, results capped, five tool rounds, 30 seconds, ten requests a minute. Lead-written text is passed as untrusted data. No env values or secrets.

## Security notes
CSP `default-src 'self'` (no inline script or style), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `frame-ancestors 'none'`. No script in `ui/` uses `innerHTML` or similar; outside text is inserted with `textContent` (a test scans the source). Research links are made only for http(s) URLs and open with `rel="noopener noreferrer"`.

## Deploy
`npm run build` copies `ui/` to `dist/ui`; `deploy/deploy.sh` ships `dist`. The server finds the UI relative to its own file. Allowed files are listed in `src/ops/ui-static.ts`; add new files there.


## Editable Setup (settings, secrets, connect flows)

Setup is a checklist with a progress bar. Each step opens inline into a form built from `GET /admin/settings` (rendered by field `type`, so a new backend field appears with no UI change). Steps: Your business (names plus the playbook editor with version history), Email, WhatsApp, Calls, Safety and rules, Lead sources.

- Files: `ui/setup.js` (page and save flow), `ui/setup-forms.js` (DOM builders per field type), `ui/setup-lib.js` (pure logic: form model, error mapping, connect view, QR poller; unit-tested in Node).
- Secrets are password inputs, never prefilled. A saved one shows Saved with Replace and Clear (Clear asks first and is applied on Save). The typed value is sent once and the form is rebuilt from the server after saving, so nothing secret stays in the page. The emailingagents admin key is used once and never stored.
- Each field shows where its value comes from: Saved here, Set in the server file, Default.
- One Save per step (the only primary button). Only changed fields are sent. A field with `confirm {token, message}` triggers a dialog and the token goes in `confirm[]`. 400 `errors[]` show next to their fields. After a save the note shows what is live from `applied`.
- When `editable` is false the reason is shown and inputs and Save are disabled. When `secretsEditable` is false only secret inputs and Connect are disabled.
- Email: a Connect emailingagents card (admin key, brand, inbox name, public address prefilled from `publicUrlSuggestion`), its steps listed with plain results and a next action on failure; a folded Use Resend instead form; a test email form.
- WhatsApp: mode cards; for a linked phone a plain ban warning, Connect (QR with three steps, polled every 2.5 s by `createQrPoller` until connected, stops after 10 minutes), daily limit and pause reason, Disconnect with confirm.
- Calls: provider cards; only that provider's fields; derived addresses as read-only rows with Copy; a test call that asks for your own number and says it will call once.
- Leaving the screen with unsaved edits asks first (hash change guard in `app.js`, `beforeunload` for closing the tab).
- Assumptions about keys: mode fields are `EMAIL_PROVIDER`, `WHATSAPP_MODE`, `VOICE_PROVIDER`, `APPROVAL_MODE`; provider fields are told apart by prefix (`SARVAM_`, `BOLNA_`/`VOICE_`, `RESEND_`/`EMAIL_FROM`, `EA_`, `BAILEYS_`/`WHATSAPP_WARMUP`). Unknown keys always show.
- Tests: `test/ui-setup.test.ts` (fake DOM and a fake settings server, no network).
