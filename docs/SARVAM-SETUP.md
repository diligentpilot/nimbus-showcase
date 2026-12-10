# Sarvam AI Voice Agents (Samvaad) as the voice provider

Set `VOICE_PROVIDER=sarvam` to place calls through Sarvam instead of Bolna (default is `bolna`). With missing Sarvam keys voice stays in dry-run, exactly like Bolna.

Sarvam's API cannot create or edit the agent (prompt, voice, tools): you build it once in the dashboard. The API only takes `app_id` + `app_version`.

## 1. Dashboard steps

1. Create an account, complete KYC, and create an org + workspace. Note `org_id` and `workspace_id` (they appear in the dashboard URL / API settings). Create an API key for the workspace.
2. Telephony: either "Rent from Sarvam" or bring your own provider (Exotel, Twilio, Plivo, Vobiz, ...). Note the **connection id** and the number the agent will call from.
3. Run `npx tsx src/voice/sarvam-prompt.ts` and use its output:
   - **Variables > Input**: create every listed variable with exactly those names (the API and campaign cohorts reject variables the agent does not define).
   - **Agent instructions**: paste the printed prompt. The placeholder syntax `{{name}}` is an assumption; if the editor uses another, re-insert each variable with the `@` picker.
   - **Variables > Output**: create `do_not_contact` (enum yes/no, default no), `booked_at`, `interest`, `notes` with the printed extraction prompts. The webhook parser reads exactly these.
   - **Tools**: create the two API tools `book_slot` and `trigger_dnc` (POST, during conversation) pointing at `PUBLIC_URL/voice-tools/<tool>`, auth bearer = `SARVAM_WEBHOOK_SECRET` (store it under Settings > Secrets). Press Test against your running server. If bearer is awkward, use `PUBLIC_URL/voice-tools/<secret>/<tool>`.
4. Test the agent in the dashboard, commit a version, note `app_id` and the version number.
5. Allow-list Sarvam's IPs (`4.213.167.70`, `35.154.84.150`) if your server sits behind a firewall.

## 2. Environment

| Var | Meaning |
| --- | --- |
| `VOICE_PROVIDER` | `sarvam` to enable (default `bolna`) |
| `SARVAM_API_KEY`, `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID` | credentials / workspace (sent as `X-API-Key`) |
| `SARVAM_APP_ID`, `SARVAM_APP_VERSION` | agent + committed version (default 1) |
| `SARVAM_CONNECTION_ID`, `SARVAM_AGENT_PHONE_NUMBER` | telephony connection and caller number |
| `SARVAM_WEBHOOK_SECRET` | long random string. Webhooks are rejected without it (fail closed). Also the bearer token for the tools |
| `SARVAM_WEBHOOK_URL` | `https://<PUBLIC_URL host>/webhooks/sarvam?secret=<SARVAM_WEBHOOK_SECRET>`. Instant calls refuse to dial without it |

Routes added: `POST /webhooks/sarvam` (only registered when `VOICE_PROVIDER=sarvam`; replies 200 immediately, processes in the background, de-duplicates by `attempt_id` in memory). The existing `/voice-tools/...` routes now also accept `SARVAM_WEBHOOK_SECRET` (path, `?secret=`, `x-webhook-secret` or bearer); with `VOICE_PROVIDER=sarvam` a secret is mandatory there. Nothing else in the Bolna path changed.

## 3. Test with one call to your own phone

1. Start the server with `APPROVAL_MODE=all`, create a lead with your own number (`consent=inbound`), let the strategist propose a call, approve it in Telegram/admin. That is the exact production path.
2. Say "book it for tomorrow 3pm" -> lead becomes BOOKED. Call again and say "don't call me again" -> lead becomes DNC. Check `GET /admin/leads/<id>`.
3. Quick direct check of credentials without the engine: the adapter returns a clear `sarvam <status> [code]: message` error in the events table (`kind=error`) if anything is wrong.

## 4. Instant outbound vs campaign

- **Instant outbound** (default, `placeCall`): one call per engine decision. Goes through policy (contact window, caps, DND, suppression, approval). Use this for the normal agent loop.
- **Campaign** (`src/voice/sarvam-campaign.ts`): Sarvam dials a whole cohort on its own schedule. **After upload these dials are NOT governed by the engine's wake-ups, strategist, approvals or policy.** Only the pre-upload filter and Sarvam's calling window / retries / rate apply. Use it for pre-cleared batches only. Stop a campaign with `status --action pause|cancel`; a lead who later asks to stop is not removed from an uploaded cohort, so also add them to Sarvam's DND list.

```
npx tsx src/voice/sarvam-campaign.ts create --name "Nov batch" --start 2026-11-02T09:00:00+05:30 --end 2026-11-06T18:00:00+05:30 --rate 0.5      # dry run
npx tsx src/voice/sarvam-campaign.ts create ... --yes
npx tsx src/voice/sarvam-campaign.ts upload --campaign <id> --leads-from-db [--ids a,b] [--limit 50] [--objective "..."]                    # dry run
npx tsx src/voice/sarvam-campaign.ts upload --campaign <id> --leads-from-db --yes
npx tsx src/voice/sarvam-campaign.ts status --campaign <id> --action pause --yes
```

Everything is a dry run unless `--yes`. Defaults: 0.5 attempts/second, window `CONTACT_WINDOW_START`-`CONTACT_WINDOW_END` in `TZ` (Asia/Kolkata), Monday-Saturday, 1 retry after 60 min on busy / no answer only, webhook to `SARVAM_WEBHOOK_URL`.

Pre-upload filter (leads that fail are listed with the reason): status ACTIVE/NEW only; has an E.164 phone; not suppressed; not in `dnd_numbers`; `consent != cold` unless `ALLOW_COLD_CALLS=true` (stricter than the engine, where cold calls are on unless it is `false`); no call in the last 20h; no duplicate phone. Each uploaded lead gets a `call_placed` event (objective `sarvam campaign`) so the engine's caps and analytics see it. Cohorts are sent with the JSON "Stream cohort" endpoint (max 1000 per request, chunked automatically), not CSV.

## 5. DND, limits, cost

- Sarvam has an org-wide DND list (dashboard Campaigns page, or their DND API) that excludes numbers from every campaign. We do not sync to it; ours (`dnd_numbers`, suppression) is checked before upload and before each instant call. Telecom NDNC rejections show up as `failure_reason` (for example "registered under TRAI NDNC") and are treated as an unanswered call, so the engine would retry; import such numbers into `/admin/dnd`.
- Limits: 10 concurrent (active or scheduled) campaigns by default; attempts per second and concurrency are plan-level and shared across campaigns, instant calls and inbound. Start at a low rate and watch connectivity; aggressive dialing can get numbers flagged as spam.
- Cost: roughly Rs 3 to 3.5 per connected minute; unanswered attempts are not billed per the pricing summary (confirm on your plan). Set `COST_VOICE_PER_MIN=3.5` for the analytics estimate.
- You are responsible for consent and TRAI/DND compliance. The agent prompt discloses it is an AI on the first line.

## 6. Not verified (read before going live)

Verified from Sarvam's docs/OpenAPI: auth header, base URLs and paths, instant outbound request/response, campaign create / status / stream-cohort schemas, both webhook payloads, tool config fields.

NOT verified, isolated in small functions so they are easy to change:
- **Campaign create shape.** Sarvam's OpenAPI says `connection_configs[].agent_phone_number` and a top-level `webhook_config`; their docs example says `connection_configs[].phone_numbers` and `app_config.webhook_config`. We send both phone fields and put the webhook in `app_config` (`connectionConfig()` / `campaignWebhook()` in `sarvam-campaign.ts`). If create returns 422, fix those two functions. Never run against a live number without a first tiny test campaign.
- **Webhook authenticity.** Sarvam documents no signing or retry policy, so the shared secret in the URL is the only protection. Redelivery de-dupe is in memory only (lost on restart).
- **Instant-outbound webhook has no `output_agent_variables`**, only `final_agent_variables`; the parser reads both. Whether extracted output variables land in `final_agent_variables` for instant calls is assumed from the docs ("including data extracted").
- **Transcript is English** (`en_text`, translated). The stop-phrase scan is therefore English plus the existing Hinglish patterns; a Hindi-only stop request relies on the agent calling `trigger_dnc` or setting `do_not_contact`.
- **Campaign lead correlation** relies on the cohort `user_identifier` / `lead_id` variable being echoed back (documented fields, not tested live). Campaign-level `metadata` is shared by all leads, so it cannot carry the lead id.
- **Tool call body.** The tool docs do not show how agent-supplied parameters (`booked_at`, `reason`) are placed in the request body; map them in the tool editor and press Test.
- **Prompt variable syntax** (`{{name}}`) and whether unknown `agent_variables` are rejected on instant calls.
- Rate-limit behaviour (429 handling is generic), the `app_variables` requirement to match agent variables (documented for cohorts only), and billing of unanswered attempts.
- Cohort processing is asynchronous; the CLI does not poll for valid/rejected counts (check the campaign page).

## 7. Customer workspaces (unit 7.1): per-workspace profiles and campaign delivery

Everything above describes the single-tenant setup of the legacy `default` workspace (server environment, `VOICE_PROVIDER=sarvam`, `/webhooks/sarvam`), and it is unchanged.

Customer workspaces do not use these environment variables for the Sarvam app. The operator maps a Sarvam voice agent to a workspace with `npm run voice -- set ...` (profile: app id and version, connection id, number, key source `platform` or `own`), and agent voice steps are sent through Sarvam **campaigns** (one campaign per agent, profile and day; cohorts of newly due people; outcomes by webhook). The platform-level `SARVAM_API_KEY`, `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID` and `SARVAM_WEBHOOK_SECRET` stay in the server environment as the shared default. The webhook URL to paste into Sarvam for a workspace is `<PUBLIC_URL>/webhooks/w/<workspaceKey>/sarvam?secret=<SARVAM_WEBHOOK_SECRET>` (`npm run voice -- webhook-url --workspace <id|slug> --reveal`).

The per-person variables of a cohort row (`name`, `first_name`, `objective`, `step_text`, `agent_name`, `attempt_ref`, plus the `callVariables` set above) must exist as input variables on the Sarvam agent; `attempt_ref` is how the webhook maps back to a lead, agent and step. Full architecture, CLI usage, the list of fields still unverified against the real service and the go-live checklist: `docs/team/VOICE.md`.
