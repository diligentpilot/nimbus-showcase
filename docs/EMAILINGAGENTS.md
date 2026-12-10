# Email via emailingagents (second email provider)

emailingagents (https://mail.yble.in) is an email-inbox API for agents. Set `EMAIL_PROVIDER=emailingagents` to send and receive all email through it instead of Resend. Resend stays the default and is untouched.

Everything below was written from the public docs. Nothing was tested against a live account (no key was available), so run `ea-check` and the test sends in step 8 before trusting it.

## Fast path (provisioning script)
`src/cli/ea-provision.ts` creates the pod, inbox, a minimal pod-scoped key and the webhook through the API and writes the results into `.env.production`. Only the dashboard steps below need you: **account creation and API key issuance cannot be automated by us.**

1. **Sign up** at https://mail.yble.in/app/signup and click the link in the verification email (until then creating keys and sending fail with `403 email_unverified`).
2. **Create the admin key** in the dashboard: API keys > new key with **organization scope** (no pod or inbox). Easiest is full access (no permission list): that also lets the script show your plan usage (billing cannot be granted in a list). If you restrict it, it needs exactly: `pod_create`, `pod_read`, `inbox_create`, `inbox_read`, `api_key_create`, `api_key_read`, `webhook_create`, `webhook_read` (plus `webhook_delete` only if you ever use `--recreate-webhook`). A key cannot hand out permissions it lacks (they are dropped silently, the script detects that). Save it as a line `EA_ADMIN_KEY=am_...` in a new file **`.env.admin`** in the project root (`chmod 600 .env.admin`). It is git-ignored. **Never put it in `.env.production`**: `deploy/deploy.sh` copies that file to the server, and the script refuses to run if it finds `EA_ADMIN_KEY` there.
3. **Set `PUBLIC_URL`** in `.env.production` (public https URL of your server). The webhook will point at `${PUBLIC_URL}/webhooks/emailingagents`.
4. **Run it**: first the dry-run, then apply:
   ```
   npx tsx src/cli/ea-provision.ts --brand "Your Brand" [--username outreach]      # prints the plan, changes nothing
   npx tsx src/cli/ea-provision.ts --brand "Your Brand" --yes                      # applies it
   npx tsx src/cli/ea-provision.ts --status                                        # read-only report any time
   ```
   Options: `--env .env.production` (target file), `--rotate-key` (a scoped key for the pod exists but its secret is lost: create a new one; the old one stays until you revoke it), `--recreate-webhook` (our webhook exists but its signing secret is not in the env file: delete it and create a new one). It is safe to re-run: it looks up pod (by `client_id gtm-<brand-slug>`), inbox and webhook first, never creates duplicates and deletes nothing unless you pass `--recreate-webhook`. Free plan: 3 inboxes, 1 webhook (organization-wide), 300 sends/month, 100/day; it warns when a limit is already used up.
   It writes `EMAIL_PROVIDER`, `EA_BASE_URL`, `EA_API_KEY` (the pod-scoped key), `EA_INBOX_ID`, `EA_INBOX_EMAIL`, `EA_WEBHOOK_SECRET`, `EMAIL_DAILY_CAP=90` and `UNSUBSCRIBE_SECRET` (random, only if missing), keeps every other line, saves the old file as `.env.production.bak-<time>` (mode 600, git-ignored) and keeps the file at mode 600. The scoped key gets only `message_send`, `message_reply`, `message_read`, `inbox_read`, `webhook_read`. Keys and secrets are never printed (only "ends with ...").
5. **Deploy**: `bash deploy/deploy.sh <domain>`.
6. **Check and test-send**: `npx tsx --env-file=.env.production src/cli/ea-check.ts --send-to you@gmail.com --yes`. In Gmail open "Show original" and confirm SPF, DKIM and DMARC pass and that `List-Unsubscribe` is present; repeat to an Outlook address.
7. **Afterwards** delete `.env.admin` (or keep it safe, outside any deploy). Also revoke leftover keys if you used `--rotate-key`.

The script finishes with the same checks as `ea-check`, run with the new scoped key, and a checklist of what is OK and what still needs you. Sections below describe the same steps by hand.

## Setup, step by step (in your emailingagents dashboard)
1. **Account**: sign up at https://mail.yble.in/app/signup and click the link in the verification email. Until you do, sending and key creation fail with `403 email_unverified`.
2. **Pod**: Pods > create one pod per brand (a pod-scoped key can only see that pod's inboxes and webhooks).
3. **Inbox**: create an inbox in that pod (Inboxes > New inbox, or `POST /v0/pods/:pod_id/inboxes {"username": "..."}`). Note the **inbox id** (`inbox_...`) and the address. Free plan: 3 inboxes.
4. **API key**: Pods > the pod > create a pod-scoped key with ONLY these permissions:
   - `message_send` (new emails)
   - `message_reply` (threaded replies)
   - `inbox_read` (only for `ea-check`)
   - `webhook_read` (only for `ea-check`)

   Receiving needs no read permission because the reply text arrives inside the webhook. Billing numbers need an unrestricted key and are never available to scoped keys, so `ea-check` skips them. The secret (`am_...`) is shown once.
5. **Webhook**: Webhooks > create one for `https://<PUBLIC_URL>/webhooks/emailingagents` with the events `message.received`, `message.bounced`, `message.complained`. Copy its signing secret (`whsec_...`, shown once). Optionally scope it to the inbox. The URL must be public https.
6. **Env** (see `.env.example`):
   - `EMAIL_PROVIDER=emailingagents`
   - `EA_API_KEY=am_...`, `EA_INBOX_ID=inbox_...`, `EA_WEBHOOK_SECRET=whsec_...`
   - `EA_INBOX_EMAIL=<the inbox address>` (so mail from our own inbox is ignored)
   - `EA_BASE_URL` (default `https://mail.yble.in`), `PUBLIC_URL`, `UNSUBSCRIBE_SECRET` (both required: no email is sent without a working unsubscribe link)
   - `EMAIL_DAILY_CAP` (default 90 with this provider; 0 turns it off)
7. **Check**: `npx tsx --env-file=.env src/cli/ea-check.ts`. It confirms the key works, prints the inbox address, shows plan usage if the key may see it, and warns when no webhook points at `${PUBLIC_URL}/webhooks/emailingagents`. It never prints the key.
8. **Test sends**: `npx tsx --env-file=.env src/cli/ea-check.ts --send-to you@gmail.com --yes` (one real email with the unsubscribe headers). Repeat to an Outlook address. In each mailbox use "Show original" and confirm SPF, DKIM and DMARC pass, check whether it landed in the inbox, spam or Promotions, click the unsubscribe link and reply once (the reply should appear on the lead's timeline if a lead has that email).

Startup logs a loud warning if `EA_WEBHOOK_SECRET` is unset; the webhook route then answers 503 and replies, bounces and complaints are not processed. The operator UI dashboard has an **Email** card showing provider, live or test mode, and whether the webhook secret is set.

## How it behaves
- A lead who has replied by email gets our next email as a **threaded reply** to their latest message (`POST .../messages/:id/reply`, subject inherited). Otherwise a new message is sent. If the message to reply to no longer exists (404) a new message is sent instead.
- Every request carries an `Idempotency-Key` derived from the lead id and a hash of the content, so an engine retry after a lost response cannot double-send (keys are kept 48 hours). Consequence: sending byte-identical subject and body to the same lead twice within 48 hours is replayed by the API and not sent again.
- Network errors, timeouts (20 s) and 5xx are retried once; 4xx never.
- `403 message_rejected`, `403 recipient_blocked` and `422 recipient_suppressed` mean that recipient is refused: the address is added to the suppression list and the send is not retried.
- `429` and `402` are logged with the Retry-After seconds or the plan-limit text and retried by the normal 30 minute retry.
- Inbound: `message.received` (reply text with the quoted chain already removed) goes to the same handler as every other channel: STOP words set do-not-contact, otherwise the strategist is woken. `message.complained` marks the lead do-not-contact and suppresses the address. `message.bounced` suppresses the address (email only) and adds a note to the lead.
- Webhook deliveries are verified (Svix style, 5 minute tolerance), only events for `EA_INBOX_ID` are accepted, and a replayed `svix-id` is ignored.
- With this provider `POST /webhooks/email` (the Resend/generic route) answers 404 unless `RESEND_WEBHOOK_SECRET` is set, so an unsigned route is not left open.

## Limits and how many inboxes you need
- 100 sends per inbox per rolling 24 hours on every plan (the app stops at `EMAIL_DAILY_CAP`, default 90, as a safety margin).
- Free plan: 300 sends/month and 100/day across the whole organization, 3 inboxes, 1 webhook. Pro: 10,000/month, 25 inboxes, 10 webhooks. Scale: 100,000/month, 250 inboxes. Prices are marked "illustrative" in their docs.
- One configured inbox (`EA_INBOX_ID`) is used by this app, so the effective ceiling today is **90 emails per day from one inbox**. The cadence sends about 4 emails per lead over a week, so one inbox sustains roughly 90 new leads a day at the first step, or about 160 to 200 leads in flight per week. Plan the month: leads x 4 must fit the plan's sends per month (Free: 75 leads in total). More inboxes need inbox rotation, which this app does not do yet.
- Sends are counted per recipient and a send the provider rejects still counts.

## Deliverability caveat
Mail goes out **from the shared service domain** (`<inbox>@<their domain>`) until custom domains are connected (their docs: DNS record generation works, sending from your own domain does not yet). Every customer shares that reputation, you cannot align DKIM to your brand, and there is no warm-up or inbox placement tooling. Treat it as fine for a pilot to people who expect your mail and risky for cold volume. Keep bounce and complaint rates low (`GET /v0/metrics/rates`), and keep `APPROVAL_MODE=all` at first.

## What is verified versus assumed
Verified in their public docs: `Authorization: Bearer am_...`; `POST /v0/inboxes/:inbox_id/messages/send` (to, subject, text, html, headers, returns `message_id`, `thread_id`); `POST .../messages/:message_id/reply` (text, html, to, headers); the `Idempotency-Key` header; error codes and statuses; webhook events and headers (`svix-id`, `svix-timestamp`, `svix-signature`), signing scheme, `message.received` payload (`message.message_id`, `inbox_id`, `from`, `extracted_text`, `thread.thread_id`); plan limits; permission names. For `ea-provision` also verified in the docs: `POST /v0/pods` (name, client_id), `POST /v0/pods/:pod_id/inboxes` (username, display_name, client_id), `POST /v0/api-keys` (name, pod_id, permissions; the response carries the secret `api_key` once; list returns `prefix` but never the secret), `POST /v0/pods/:pod_id/webhooks` (the `whsec_` secret is returned only on create, never by get/list/update), `GET /v0/billing/usage` (needs an unrestricted key; scoped or listed keys get 403), name-taken answers `403 already_exists`, and that permissions the creating key lacks are dropped silently from a new key.

Assumed, each isolated in one place (`src/channels/emailingagents.ts`):
- **Custom headers pass through**: that `List-Unsubscribe` and `List-Unsubscribe-Post` in `headers` reach the recipient unchanged. Check "Show original" in step 8.
- **Bounce and complaint payload shape** is not documented. `affectedRecipients()` assumes the same envelope as `message.received` with the recipients in `message.to` (it also tries `recipients`, `recipient`, `bounce.recipients`, `complaint.recipients`). If no address is found the app finds the lead through the message id it stored when sending.
- `message.bounced` is treated as always suppressing (their docs say the address is suppressed).
- `GET /v0/webhooks` items have `url`, `event_types`, `enabled` (used only by `ea-check`).
- `GET /v0/inboxes/:id` returns `inbox_id`, `email`, `status` (used only by `ea-check`).
- A reply may be sent with `to` set explicitly; the docs list `to` as a reply field.

## Things only you can do by hand
(With the provisioning script above, only: sign up and verify the email, create the one admin key, set `PUBLIC_URL`, deploy and check the test mails. The text below is the fully manual route.)

Create the account and verify the email, the pod, inbox, scoped key and webhook (and copy both secrets), and put the env vars on the server (`.env.production`, then `deploy/deploy.sh`). Check the test mails land in the inbox. The suppression list lives in both systems: if you clear an address in emailingagents (`DELETE /v0/suppressions/:address`) it stays suppressed here.

## Suggestions for the emailingagents roadmap (from what outreach needs)
1. **Custom domain sending with real DKIM/SPF/DMARC** (a subdomain per brand). It is the single biggest deliverability gap.
2. **Warm-up** (a ramp scheduler per inbox/domain) and inbox placement tests.
3. **Per-send unsubscribe handling**: honour `List-Unsubscribe` one-click and a first-class unsubscribe event or list so the platform suppresses automatically, plus guaranteed pass-through of the two headers.
4. **Documented bounce and complaint webhook payloads** (recipient address, hard or soft, reason) and a `message.bounced` that says whether it was suppressed.
5. **Inbox rotation / pooled sending**: send through a pod's inbox pool with per-inbox caps, so volume beyond 100 a day per inbox needs no client-side logic.
6. A per-key **send budget** and a billing-read permission usable by scoped keys, so a tool can show remaining sends without an unrestricted key.

## One-click connect from Setup
`POST /admin/settings/email/connect { adminKey, brand, username?, publicUrl? }` (the Email card in Setup) runs the same provisioning as `src/cli/ea-provision.ts --yes`: it creates or reuses the pod, inbox, pod-scoped key (the same minimal permission list) and webhook, then saves only the results: `EA_API_KEY`, `EA_INBOX_ID`, `EA_INBOX_EMAIL`, `EA_WEBHOOK_SECRET`, plus `UNSUBSCRIBE_SECRET` (generated if missing), `EMAIL_PROVIDER=emailingagents` and `EMAIL_DAILY_CAP=90` (if unset). The admin key is used in memory for that one request: never stored, never logged, redacted from every error. It then switches email on live and runs the same checks as `ea-check`. It needs `SETTINGS_ENCRYPTION_KEY` (otherwise it refuses before creating anything) and a public https `PUBLIC_URL` (send it in the same request). Re-running is safe: existing resources are reused. If a key or webhook already exists but its secret was never saved, it stops with a plain explanation (409) instead of creating duplicates; use the CLI with `--rotate-key` or `--recreate-webhook`. The shared code is `src/settings/ea-connect.ts`; the CLI writes to the env file, the API writes to the encrypted settings.

## Per-workspace connect (unit 7.2): each business connects its own inbox
Every customer workspace connects EmailingAgents itself in Integrations > Email (Service: EmailingAgents, the default; Resend is the second choice). The owner pastes an **organization key** (EmailingAgents dashboard > API keys, organization scope, full access) and optionally an inbox name. `PUT /api/v1/workspaces/:id/channels/email { provider: "emailingagents", apiKey, username? }` (admin or owner):

- The key is used in memory for this one request (pod, inbox, key and webhook creation) and is **never stored, logged, audited or returned**.
- It creates, or reuses on a repeat (idempotent, by `client_id`): a pod named after the workspace (client_id `gtm-<name>-<workspace id>`, so two workspaces can never share one), an inbox (the typed name, else derived from the business name), a **pod-scoped key with only the engine permissions** (`ENGINE_KEY_PERMISSIONS`) and a webhook to `${PUBLIC_URL}/webhooks/w/<workspaceKey>/emailingagents` with the three events.
- Stored per workspace in the encrypted settings: `EMAIL_PROVIDER=emailingagents`, `EA_API_KEY` (the scoped key), `EA_INBOX_ID`, `EA_INBOX_EMAIL`, `EA_WEBHOOK_SECRET`. The daily cap defaults to 90 for this provider.
- Errors are plain English with the field to fix: `invalid_key`, `email_unverified` (field apiKey), `inbox_limit`, `webhook_limit`, `plan_limit` (402), `username_taken`, `username_reserved` (field username), `emailingagents_unreachable`, `server_not_ready` (503: the server lacks `PUBLIC_URL` or `UNSUBSCRIBE_SECRET`; nothing is created).
- Status (`GET .../channels`, `email`): `status` = `not_connected | waiting | connected` (waiting = sending is set up but the webhook secret is not saved, so replies are not coming in), the sending address in `fromEmail`, and `problem` when the server's own setup is incomplete.
- Replies, bounces and complaints arrive on that workspace's URL, are verified with that workspace's own signing secret (another workspace's secret gets 401) and only count for that workspace's inbox id; they land in that workspace's engine only.
- **Unsubscribe links are per workspace**: `/unsubscribe?e=<email>&w=<workspace id>&s=<signature>`. The signature covers the workspace id, so a link works for that workspace only (a changed or removed `w` is refused). The opt-out is recorded in that workspace. Links of the default workspace are unchanged.
- The platform lends a customer workspace's EmailingAgents adapter only `PUBLIC_URL`, `UNSUBSCRIBE_SECRET` and `EA_BASE_URL` (never the other way round, never shown).
- **Disconnect** removes the stored values only. It deletes nothing at EmailingAgents (the organization key is not kept, so we cannot; the old pod, inbox, key and webhook stay until the owner removes them there). Connecting again after a disconnect issues a **new** scoped key and replaces this workspace's webhook; the old key stays valid until revoked.
- A webhook URL contains the workspace webhook key: rotating the key (`POST .../webhook-key/rotate`) breaks the registered webhook until the owner disconnects and connects again.
- Free plan: 1 webhook organization-wide, so a second workspace on the same free account gets `webhook_limit`; 3 inboxes gives `inbox_limit` on the fourth.

**Server requirement:** `UNSUBSCRIBE_SECRET` is read from the server environment, or from the default workspace's saved settings (generated by the Setup email connect). If neither exists, workspaces cannot connect and see "Email cannot go out yet: the server is missing the key that signs unsubscribe links". The operator must add `UNSUBSCRIBE_SECRET` (a long random value, never changed afterwards because links already sent depend on it) to the server env, and a public https `PUBLIC_URL`.
