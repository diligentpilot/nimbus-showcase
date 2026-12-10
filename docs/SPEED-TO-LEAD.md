# Inbound speed-to-lead

A business gets a lead from a Meta ad, a Google form or a website form. Within seconds the system calls them (voice agent), sends an acknowledgement, asks a few qualification questions on the call, offers a short meeting with the founder, and keeps following up if they do not answer. These people asked to be contacted, so their consent is `inbound`.

## How it works

1. **Intake** (`src/ops/leads-intake.ts`, `src/ops/meta-leads.ts`): a route receives the lead, normalises the phone (Indian formats), dedupes, stores the consent evidence, and answers immediately.
2. **First touch, right now**: the server runs that lead's engine pass in the background straight away (it does not wait for the 5 s timer). The first touch is **deterministic** (`src/inbound.ts`): no strategist LLM, no research, no LLM writer. Message text comes from the playbook templates.
3. **Research** (if configured) runs in the background after the first touch.
4. **Later wakes**: if an LLM strategist is configured it takes over once the first touch is done (it is told the lead is inbound: warm, quick, reference what they asked, never pushy). Without an LLM the deterministic inbound cadence continues.

Only leads created by these routes have `attrs.inbound = true` and use this flow. A CSV import that happens to have a `source` column does not.

### Default cadence (times are from the SLA start)

| When | What |
|---|---|
| 0 | Voice call. Email acknowledgement if there is an email. |
| +2 min | WhatsApp acknowledgement, only if the call went unanswered (sent at 0 if voice is unavailable). |
| +30 min | Second call (if not connected). |
| +4 h | Third call. |
| Next morning, window start | WhatsApp, or email if WhatsApp is unavailable or blocked. |
| Day 3 (window start + 1 h) | Final attempt (call), then the lead is completed. |

- If someone connects (answers a call or replies) there are no more calls: one recap message next morning, then complete.
- "Unanswered" means the voice provider's call-ended webhook said so. If no result has arrived by +2 min the call is assumed still ringing/in progress, and the WhatsApp waits until 5 min after the call was placed. In dry-run there are no call results, so the WhatsApp goes at +5 min.
- A WhatsApp send blocked by the throttle (cap, spacing, pause, per-lead limit) **degrades to the email version** for the next-morning/final/recap steps. For the +2 min acknowledgement the email acknowledgement has normally already gone, so a blocked WhatsApp there is skipped and the cadence carries on rather than sending a duplicate email.
- Out of the contact window (e.g. 11 pm): nothing is sent, a clear "Note" event is logged, and the first touch is scheduled for window start (exactly, e.g. 09:00). The SLA clock starts then.
- All policy gates still apply to every action (suppression, DND, hours, caps, WhatsApp throttle).

### The first minute

```
t+0.0 s   POST /webhooks/leads  -> lead created, {lead_id, duplicate:false} returned (about 100 ms)
t+0.1 s   engine pass starts in the background (no timer wait)
t+0.1 s   voice call placed (tag first_call)       <- first_touch_attempt_at
t+0.1 s   email acknowledgement (if email)
t+~40 s   provider reports "no answer"
t+2 min   WhatsApp acknowledgement (if unanswered)
t+30 min  second call ...
```

## Routes

### POST /webhooks/leads (generic)

Zapier, Make, Google Forms (Apps Script), website forms, anything. JSON or form-encoded. Auth: `LEADS_WEBHOOK_SECRET` in the `x-webhook-secret` header or `?secret=` (constant-time compare; **503 while the secret is unset**, 401 if wrong). Prefer the header: query strings end up in proxy logs.

Fields: `name`, `phone`, `email`, `company` plus anything else (kept as lead attributes). Aliases accepted: `full_name`, `first_name`+`last_name`, `mobile`, `phone_number`, `whatsapp`, `email_address`, `company_name`, `organization`, `business`, and `interested_in` (to `interest`), `comments`/`enquiry` (to `message`). Useful extras: `city`, `budget`, `interest`, `campaign`, `utm_*`, `form_id`, `message`, `source` (e.g. `google_form`), `lead_id` or `external_id` (idempotency), `consent` or `consent_text` (the checkbox wording/value is stored as evidence).

```bash
curl -X POST "$PUBLIC_URL/webhooks/leads" \
  -H "x-webhook-secret: $LEADS_WEBHOOK_SECRET" -H "content-type: application/json" \
  -d '{"name":"Asha Rao","mobile":"98765 43210","email":"asha@example.com","city":"Pune","interest":"3BHK","utm_campaign":"diwali","consent_text":"I agree to be contacted"}'
# -> {"lead_id":"...","duplicate":false}

curl -X POST "$PUBLIC_URL/webhooks/leads?secret=$LEADS_WEBHOOK_SECRET" \
  -d "name=Asha+Rao&phone=9876543210&city=Pune"      # form-encoded works too
```

Errors: 422 when there is no valid phone or email, 400 for an unreadable body.

### GET/POST /webhooks/meta-leads (Meta Lead Ads)

Answers **404 unless `META_LEADS_VERIFY_TOKEN`, `META_APP_SECRET` and `META_LEADS_TOKEN` are all set**. GET verifies the challenge. POST checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `META_APP_SECRET`), replies 200 immediately, then for each `leadgen` change fetches `GET https://graph.facebook.com/{META_GRAPH_VERSION}/{leadgen_id}?access_token=META_LEADS_TOKEN`, flattens `field_data` and ingests it (`source=meta_ad`, `external_id=leadgen_id`, `form_id`, `meta_ad_id`, ...). Meta retries are harmless (deduped on the lead id).

Setup (check each step against Meta's current UI, it changes):
1. In your Meta app add the **Webhooks** product, choose **Page**, subscribe to the `leadgen` field. Callback URL `$PUBLIC_URL/webhooks/meta-leads`, verify token = `META_LEADS_VERIFY_TOKEN`.
2. Copy the app secret to `META_APP_SECRET`.
3. Subscribe your app to the Page (`POST /{page-id}/subscribed_apps?subscribed_fields=leadgen` with a page token), and make sure the app has `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement` (+ `pages_manage_ads`/`ads_management` as Meta requires). Advanced access/app review is needed outside development mode.
4. Generate a long-lived **Page access token** with those permissions as `META_LEADS_TOKEN`.
5. Test with Meta's Lead Ads Testing Tool, then watch the Leads page.

### Zapier / Google Forms

- Zapier: trigger "New Response in Google Forms" (or any trigger), action "Webhooks by Zapier > POST", URL `$PUBLIC_URL/webhooks/leads`, payload type JSON, header `x-webhook-secret`, map name/phone/email and the answers.
- Google Forms without Zapier: Apps Script `onFormSubmit` trigger doing `UrlFetchApp.fetch(url, {method:'post', contentType:'application/json', headers:{'x-webhook-secret':SECRET}, payload: JSON.stringify({name, phone, email, source:'google_form', consent_text})})`.

### Admin: add a test lead

`POST /admin/leads/intake` (bearer token) `{name, phone, email, company, asked_to_be_contacted}`. Used by the **Add a test lead** form on the Upload page. `consent=inbound` only when `asked_to_be_contacted` is true; otherwise `existing_contact` (calls and WhatsApp allowed, standard daily limits, and `INBOUND_AUTO_FIRST_TOUCH` does not apply). Re-adding the same phone within 24 h is a duplicate and starts nothing; use another number or wait.

## Idempotency and consent evidence

- Same external id: duplicate, ever. Same phone or email within 24 h: duplicate (`duplicate:true`), a "Note" event is added to the existing lead, the cadence is **not** restarted.
- A person on the suppression list who submits again is never contacted: within 24 h it is a duplicate of the stopped lead; later it creates a lead that is completed on arrival with a policy event.
- Stored on `lead.attrs`: `inbound`, `source`, `received_at`, `sla_start_at`, `external_id`, campaign/form/utm attributes, `consent_text`, and `consent_evidence`. Form fields cannot overwrite the internal ones.

## Qualification

Playbook sections (see `playbook.example.md`): `## Inbound acknowledgement` (`{name}`, `{business}`; used for the WhatsApp and email acknowledgements) and `## Qualification questions` (bullets; defaults: what are you looking for, timeline, budget range).

On an inbound lead the voice agent's first sentence says it is an AI assistant calling on behalf of the business about their enquiry, asks permission, asks the questions, offers a short founder meeting (reschedule supported) and calls the stop tool if asked. Output variables, read from Bolna `extracted_data` and Sarvam `final/output_agent_variables`: `qualification_summary`, `interest_level` (high/medium/low/none), `budget`, `timeline`, `notes`. Create the four new ones on your Sarvam agent (`npx tsx src/voice/sarvam-prompt.ts` prints them) and in the Bolna extraction prompt (already in `voiceAgentDefinition`). **Existing agents keep working**; qualification is simply absent until you add them. The result is stored in `lead.attrs.qualification`, in the `call_ended` timeline event, and added to the founder's booking alert (if the voice tool booked mid-call, a second alert carries the answers when the call ends).

## Approval trade-off: INBOUND_AUTO_FIRST_TOUCH

Shadow mode (`APPROVAL_MODE=all`) holds the first call until a human taps approve, and the speed advantage is gone (the speed card then includes your approval time). `INBOUND_AUTO_FIRST_TOUCH=true` lets the deterministic first touch of an inbound lead skip the queue: the first call and the acknowledgement templates (email, WhatsApp), only for `consent=inbound` leads, only with the fixed template text. Everything after (second call onward, any LLM-written message) still follows `APPROVAL_MODE`. Policy checks still run on every action. **Default false** so the first pilot is fully supervised. Trade-off: a mistake in the template or a wrong number reaches a real person immediately, with no human in the loop. Recommended path: pilot with it off, review a week of drafts, then turn it on.

## DND

Inbound enquirers on the DND registry stay blocked for calls (and WhatsApp) by default; they still get email. `ALLOW_INBOUND_DND_CALLS=true` allows calls (not WhatsApp) to DND-registered inbound leads. Confirm with your lawyer or telecom advisor before enabling; this system does not give legal advice. Not enabled anywhere by default.

## Limits relaxed for inbound leads only

The cold defaults (2 touches/day, 20 h between touches on one channel) cannot fit "call, +2 min, +30 min, +4 h". For leads with `consent=inbound` and `attrs.inbound=true` only, the daily cap is `INBOUND_MAX_TOUCHES_PER_DAY` (default 6) and same-channel spacing is `INBOUND_MIN_MINUTES_BETWEEN_SAME_CHANNEL` (default 20). The total cap (12), WhatsApp throttle, hours, suppression and DND are untouched. A reply to something the lead just wrote uses the separate conversational fast-lane (see `docs/RUNBOOK.md` section 6c).

## Metrics ("Speed to lead" card, `GET /admin/dashboard` field `inbound`)

Per inbound lead: `received_at`, `sla_start_at` (arrival, or window start for after-hours leads), `first_touch_attempt_at` (first call placed or message sent), `first_connected_at` (first answered call or reply). Card: median and p90 (nearest-rank) time to first attempt, % attempted within 1 and 5 minutes (denominator: leads whose clock has started; unattempted leads count as misses), call answer rate (answered / ended calls), qualification rate (qualified / leads with an answered call), meetings from inbound leads.

## Not verified

- Meta: the webhook payload, challenge parameters and the lead-retrieval response were checked against Meta's developer docs on the day of writing; nothing was tested against a live Meta app. The signature scheme (hex HMAC-SHA256 of the raw body) is Meta's long-standing behaviour but that docs page does not spell it out. `META_GRAPH_VERSION` default `v25.0` is an assumption. Page-subscription steps are from memory of Meta's flow; follow Meta's current UI.
- No real call, WhatsApp or email was sent in any test. The dry-run timing below is only our own code path; real latency adds the voice provider's API call and ringing time.
- The Bolna/Sarvam inbound prompt and output variables are untested against the real providers (Sarvam's `{{variable}}` syntax was already an assumption).
- Whether DND registry calls to enquirers are lawful depends on your circumstances; this is not legal advice.

Measured in dry-run (fake adapters, local server, temp DB): request to recorded `call_placed` was 141 ms (approval off) and 109 ms (`APPROVAL_MODE=all` + `INBOUND_AUTO_FIRST_TOUCH=true`).
