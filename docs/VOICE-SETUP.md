# Voice channel setup (Bolna + Sarvam + Exotel/Plivo)

## Env vars
| Var | Purpose | Default |
|---|---|---|
| `BOLNA_API_KEY` | Bolna API key (Bearer) | required |
| `BOLNA_AGENT_ID` | Agent UUID (printed by sync-agent on create) | required for calls |
| `BOLNA_WEBHOOK_SECRET` | Shared secret checked on webhooks | unset = no check |
| `VOICE_FROM_NUMBER` | Caller ID, E.164 | Bolna account default |
| `FOUNDER_NAME` | Who the meeting is with | "the founder" |
| `COMPANY_NAME` | Company named in the AI disclosure | "our company" |
| `CAL_BOOKING_URL` | Booking link mentioned to the lead | unset (agent asks for a slot) |
| `SARVAM_VOICE` | Sarvam Bulbul voice name | `anushka` |
| `VOICE_WEBHOOK_URL` | Public URL Bolna posts call results to (set on agent) | unset |
| `VOICE_TOOL_BASE_URL` | Optional public URL for `book_slot`/`trigger_dnc` tool calls | unset |
| `VOICE_TELEPHONY` | Telephony provider key in the agent config | `plivo` |

## Steps
1. Create a Bolna account (bolna.ai), get an API key. Connect your telephony provider (Exotel or Plivo) and Sarvam in the Bolna dashboard, and buy/attach an Indian number (caller ID must be a number you are allowed to use).
2. Preview the agent: `npx tsx src/voice/sync-agent.ts --dry-run`. Then set `BOLNA_API_KEY` and run it without `--dry-run` to create the agent; copy the printed `BOLNA_AGENT_ID`. Re-running with the id set updates it.
3. Point the agent's `webhook_url` at your server's voice webhook (`VOICE_WEBHOOK_URL`). Bolna documents no signature; it posts from IPs 13.203.39.153, 13.126.9.249, 13.202.133.53 - allowlist them. If you set `BOLNA_WEBHOOK_SECRET`, the request must carry it as `x-webhook-secret` (or `Authorization: Bearer`, or an HMAC-SHA256 hex body signature in `x-bolna-signature`). Since Bolna cannot add headers itself, put the secret in the webhook URL path/query, check it in the server, and forward it as `x-webhook-secret`.
4. Sarvam voice: `SARVAM_VOICE` selects the Bulbul voice; model ids (`bulbul:v2`, `saarika:v2.5`) are in `src/voice/agent.ts`. Confirm they match your Bolna dashboard.
5. Post-call data: the agent has an extraction task returning `dnc_requested` and `booked_at`; the webhook parser reads those from `extracted_data`. The prompt also tells the agent to call `book_slot` / `trigger_dnc`; those tools only do something if `VOICE_TOOL_BASE_URL` is served.

## Compliance (India)
- TRAI DND/TCCCPR: commercial calls to numbers on the NDNC/DND registry need consent; check numbers against the registry and use the telemarketer registration/header rules for your telephony provider. Cold calling is your legal responsibility; consult counsel.
- Calling hours: keep to roughly 9:00-21:00 IST (policy layer should enforce; Bolna also has call guardrails).
- The agent discloses it is an AI on the first line and honours stop requests immediately (DNC is recorded by the engine and the number suppressed).

## Test with one call to your own phone
1. Create a lead with your own number: `consent: 'inbound'`.
2. Trigger the call through the engine (or POST directly to `https://api.bolna.ai/call` with `agent_id`, `recipient_phone_number`, `user_data.lead_id`).
3. Try: answer and book a time; call again and say "dobara call mat karo"; call again and don't pick up. Confirm lead status becomes BOOKED / DNC / retried.

## Unverified details
Verified from Bolna docs: `POST /call` request/response, execution fields and statuses, webhook IP allowlist, v1 `POST /agent` shape. Assumed (isolated in `src/voice/agent.ts` and `src/voice/sync-agent.ts`): Sarvam provider_config field names and model ids, extraction task config, tool `tools_params` for custom URL tools, `PUT /agent/{id}` for updates, and that the webhook body equals the execution payload with our `user_data.lead_id` echoed in `user_data` or `context_details`. The parser searches several locations for lead id.
