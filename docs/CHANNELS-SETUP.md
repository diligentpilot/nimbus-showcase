# Channel setup: Email (Resend) and WhatsApp (Meta Cloud API)

> Alternative email provider: your own emailingagents, see `docs/EMAILINGAGENTS.md` (`EMAIL_PROVIDER=emailingagents`).

## Email via Resend
1. Create a Resend account, add your **sending domain** (use a subdomain such as `mail.yourco.in`, not your root domain).
2. Add the DNS records Resend shows: **SPF** (TXT), **DKIM** (CNAME/TXT), and set a **DMARC** TXT record (`v=DMARC1; p=none; rua=mailto:...`, tighten later). Wait for "Verified".
3. Create an API key (sending access). Warm up the domain: start at a few dozen emails/day and ramp over weeks.
4. Env:
   - `RESEND_API_KEY`, `EMAIL_FROM` (e.g. `Asha <asha@mail.yourco.in>`), `EMAIL_REPLY_TO`
   - `PUBLIC_URL` (public https base of this server), `UNSUBSCRIBE_SECRET` (long random string). The adapter is disabled (returns null) unless all four of key, from, PUBLIC_URL and secret are set.
5. Every email carries `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` and a footer link to `PUBLIC_URL/unsubscribe?e=<email>&s=<hmac>`. The server must handle **both GET and POST** on that path using `handleUnsubscribeRequest(url.searchParams, env)` and then mark the lead DNC / suppress the address.
6. Inbound replies (set `EMAIL_REPLY_TO` to an address that reaches the webhook):
   - **Resend Inbound**: enable receiving on a domain/subdomain (MX records), then add a webhook for `email.received` pointing to `PUBLIC_URL/webhooks/email`. Set `RESEND_WEBHOOK_SECRET` to the webhook signing secret (`whsec_...`, Svix signatures). The event has metadata only, so call `await parseEmailInboundAsync(raw, headers, env)` (fetches the body from `GET /emails/receiving/{id}`).
   - **Any forwarder** (Postmark inbound, Zapier/n8n, Cloudflare Email Worker): POST JSON containing `from` and `text` (or `html`) to the webhook; `parseEmailInbound` handles it synchronously. If you leave `RESEND_WEBHOOK_SECRET` unset, nothing is verified, so protect that route another way (secret path or network rule).
   - Quoted history (`>` lines, "On ... wrote:", Outlook headers) is stripped.
7. India: include a physical address/company identity in templates and honour opt-outs immediately (DPDP Act 2023 expects consent/withdrawal to be easy).

## WhatsApp Cloud API (official Meta only)
1. Create a Meta Business account (complete business verification), a Meta app (type Business) and add the **WhatsApp** product.
2. Add a **dedicated phone number** (cannot be currently registered on the WhatsApp consumer/Business app unless migrated). Note the **Phone number ID**.
3. Create a **System User** token with `whatsapp_business_messaging` + `whatsapp_business_management` (permanent token) -> `WHATSAPP_TOKEN`.
4. Env: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` (App settings > Basic), `WHATSAPP_VERIFY_TOKEN` (any string you choose), `WHATSAPP_API_VERSION` (default `v25.0`; v26.0 is listed by Meta as released Jul 2026, set it once you have tested), `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANG` (default `en`), `WHATSAPP_TEMPLATE_PARAMS` (`2` default, or `1`).
5. **Webhook**: in the app's WhatsApp > Configuration set callback URL `PUBLIC_URL/webhooks/whatsapp` and the verify token; subscribe to the `messages` field. Server: GET -> `verifyWhatsappChallenge(searchParams, env)` (respond 200 with the returned string, else 403); POST -> `parseWhatsappWebhook(rawBody, headers, env)` using the **raw** body (signature `X-Hub-Signature-256`). Always return 200 quickly.
6. **24h window / templates**: free-form text is only allowed within 24h of the lead's last inbound message. Pass `hasOpenWindow` to `createWhatsappAdapter(env, { hasOpenWindow })` (e.g. check for a `message_received` WhatsApp event in the last 24h). Otherwise the adapter sends the approved template and refuses to send at all if `WHATSAPP_TEMPLATE_NAME` is unset. It never sends free-form outside the window.
7. **Template requirements**: category **Utility** or **Marketing** (cold outreach is Marketing and is per-message charged), body only, with variables `{{1}}` = lead first name and (if `WHATSAPP_TEMPLATE_PARAMS=2`) `{{2}}` = the agent-written message. Example body: `Hi {{1}}, {{2}}  Reply STOP to opt out.` Variables cannot contain newlines/tabs or 4+ consecutive spaces (the adapter flattens them), and templates must not start/end with a variable. Submit in WhatsApp Manager and wait for approval (minutes to 48h); the language code must match the approved one.
8. India notes: only message people who opted in (policy layer enforces consent); Meta quality rating drops with blocks/reports, which lowers messaging limits (start at 250 unique users/24h tier; business verification raises it). Include an opt-out line; inbound STOP is detected by the engine.
