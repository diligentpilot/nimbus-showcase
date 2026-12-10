# WhatsApp via Baileys (UNOFFICIAL, proof-of-concept only)

## Risk, plainly
Baileys drives the WhatsApp Web protocol without Meta's permission. This violates WhatsApp's Terms of Service. The number can be restricted or permanently banned at any time, with no appeal you can count on. Use a **dedicated secondary number you can afford to lose**, never your main or customer-facing number. For production use the official Cloud API (`WHATSAPP_MODE=cloud`, the default).

The adapter is deliberately honest: plain text only, one send at a time with a random 20-60 s gap, no typing/presence simulation, no text mutation, no proxy or fingerprint tricks. This lowers risk; it does not remove it.

## Pairing
1. Put the SIM in a phone with WhatsApp installed and registered on that number.
2. Set `.env`: `WHATSAPP_MODE=baileys`, `BAILEYS_AUTH_DIR=./data/baileys-auth` (keep it out of git; it holds the session keys), `WHATSAPP_WARMUP_START=<today, YYYY-MM-DD>`.
3. Run `npx tsx src/channels/baileys-login.ts`. A QR code prints in the terminal.
4. On the phone: WhatsApp > Settings > Linked devices > Link a device, scan the QR.
5. The script prints "Paired" and exits. Start the server normally (`npm run dev`); it reconnects from the saved credentials. If no creds exist, the server also prints a QR on boot.

## Warm-up
Set `WHATSAPP_WARMUP_START` to the day you start. The policy layer ramps the rolling-24h cap: 5/day from day 0, 10 from day 3, 20 from day 7, 30 from day 14, 40 from day 21. Before day 0 of real use, chat normally from the phone for a few days (with real contacts who reply). The policy also enforces: min gap between sends, max 3 messages per lead, pause after repeated send errors, and pause when many sends get zero replies. Keep `APPROVAL_MODE=all` during the PoC.

## Rules the agents follow
See `src/whatsapp-rules.ts`: message only people who know the business, short personal first message with one question, no links/attachments, never two messages in a row without a reply, max 3 per person, stop immediately on "stop", never route around a blocked send, never copy the same text to many people.

## Failure behaviour
- Transient disconnects: reconnect with exponential backoff (2 s doubling, capped at 5 min).
- Logged out (401), restricted (403), session replaced (440) or bad session (500): **no retry**. A loud error is logged, status becomes `logged_out`/`closed`, and every send returns `{ok:false, error:'whatsapp session unavailable'}` so the engine's error-based pause triggers.
- A number not on WhatsApp returns `{ok:false, error:'number is not on WhatsApp'}`.

## If the number is banned
1. Stop the server. Do not re-pair or try new devices on the same number.
2. Delete `BAILEYS_AUTH_DIR`.
3. You may request a review from inside WhatsApp on the phone; expect no guarantee.
4. Do not immediately move the same list to another number and blast it. Review the list, consent and copy first (the no-reply guard exists for this reason), or switch to the official Cloud API.

## Maintenance
All Baileys calls are in the "driver" section of `src/channels/baileys.ts`. Baileys is on a release-candidate line (7.0.0-rc14 at time of writing, pinned); expect API drift when upgrading. In v7 `printQRInTerminal` is removed (QR is rendered by us via `qrcode-terminal`) and inbound chats may use `@lid` JIDs, which are mapped back to phone numbers via `remoteJidAlt` or Baileys' LID mapping; messages that cannot be mapped are ignored.
