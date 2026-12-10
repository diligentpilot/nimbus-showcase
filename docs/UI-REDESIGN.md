# UI redesign: four simple screens

Goal: a founder or ops person (not an engineer) opens the app and always knows what needs them. Today the UI has about eight pages organised around our system's parts. The redesign organises it around what the person is trying to do.

Reference points: the Frontrunner app (left sidebar, an Inbox with a count badge, one primary action per page, heavy settings tucked into a System group) and the approved mockups in this project's chat history (Today, Conversations with a unified timeline, Leads, Setup).

## Principles
1. **The unit is a person, not a lead row or an event.** Everything about one person (calls, WhatsApp, emails, drafts, handoffs, bookings) lives in one timeline.
2. **Home answers one question: what needs me?** Everything else is secondary.
3. **One primary button per screen.** Other actions are quiet buttons.
4. **Plain words.** No funnel, policy block, dry-run, adapter, throttle, DNC jargon in the main UI. Say "test mode", "held back", "asked us to stop". Sentence case, verb-first buttons, no "successfully", no "please", no exclamation marks.
5. **Honesty about reality.** A persistent banner while any channel is in test mode. Never show "sent" for something only recorded.
6. **Hide detail, don't delete it.** Dashboard analytics, funnel, per-step conversion, cost per meeting, error lists, policy-block reasons and the analyst chat move behind a "Details" link (a secondary page reachable from Today), not the main navigation.
7. **Works on a phone** (375 px wide), light and dark, keyboard accessible, CSP-safe (no inline scripts, textContent only for any text from outside).

## Navigation (left sidebar on desktop, top row on phones)
Today (badge = number of things that need the person) · Conversations · Leads · Setup. A small "Details" link sits under Today's content, and Sign out in the footer of the sidebar.

## Screen 1: Today
- Test-mode banner when any channel is not live, with a "Finish setup" link to Setup.
- Pause/resume control, quiet, top right, with the current state in words ("Outreach is running" / "Outreach is paused").
- Three numbers: New leads (today), Talking now (people with activity in the last 24 hours and automation active), Meetings booked (upcoming).
- **Needs you**: one row per open handoff and per waiting draft group. Each row: name and company, one line on what they want (from the handoff summary), and one or two buttons (Reply, Book meeting; for "not now" cases: Remind me, Close). Rows open the person in Conversations.
- **Waiting for your OK**: the number of drafts and a Review drafts button that opens Conversations filtered to people with drafts.
- Empty state when nothing needs the person: "Nothing needs you right now" with the next scheduled thing, e.g. "Next message goes out at 9:00 am".

## Screen 2: Conversations (the central place)
Two panes (list and thread). On phones, list first, tap to open the thread.

**List (left)**: one row per person, newest activity first, "Needs you" first. Each row: channel icon of the latest item, name, one-line preview, a small status chip: Needs you, AI replying, Booked, Stopped, You're replying. Search by name, company, phone or email. A filter for status (All, Needs you, Waiting for OK, Booked, Stopped).

**Thread (right)**:
- Header: name, company, phone, email, where the lead came from and when. Status chip. A Take over / Hand back to AI switch (Take over = open a handoff with reason "you took over"; Hand back = resolve it with 'resume'; both reuse the handoff API).
- A "why this needs you" banner when a handoff is open, with a Book meeting button.
- Channel filter chips: All, WhatsApp, Email, Calls. Filtering never hides system moments.
- One chronological timeline across ALL channels:
  - WhatsApp messages as bubbles (lead on the left, AI or human on the right), each with a small label: channel icon, time, who wrote it (AI or You or the lead's name).
  - Emails as cards with subject and a short body, expandable for the full text.
  - Calls as cards: direction, time, answered or not, duration; expandable to the transcript (agent and person lines) and the outcome the AI recorded. No audio (we do not store recordings).
  - System moments as quiet centered lines: lead arrived from X, AI handed this over to you, meeting booked for ..., asked us to stop, held back because ... (plain-language reason), test mode "recorded, not sent".
  - Drafts waiting for approval appear inline at the right place with Approve, Edit, Discard. This replaces the Approvals page. Approving shows the honest outcome (sent, recorded in test mode, or held back and why).
  - The research brief (if any) is a collapsed "What we know about them" block at the top of the thread, with source links (http/https only).
- Reply box at the bottom: channel picker (WhatsApp, Email, Call now; only usable ones enabled, with the reason shown for the others, e.g. "WhatsApp: outside the 24-hour window" or "Email: no address"), a text field, Send. Sending as a human uses the existing human-reply path and respects stop requests and the pause switch.
- Quiet actions in a menu: Mark meeting booked, Close as not interested, Mark do-not-contact (with confirm).

## Screen 3: Leads
- Drop a CSV or choose a file, consent choice in plain words, optional do-not-disturb list, a result summary. A sample CSV download and a one-line column help.
- Add one lead: name, phone, email, company, a checkbox "This person asked to be contacted".
- A simple list of recent leads with a status word and a link to their conversation.

## Screen 4: Setup (a checklist, not a settings form)
A progress bar ("2 of 4 ready to go live") and one row per step, each with a state (Done, Needs setup) and one Connect or Edit button that expands inline:
1. **Your business**: company name, sender name, founder name, a short description of the offer, tone, the playbook text. (Reads and writes the playbook if the settings store exists; otherwise shows what to edit and where.)
2. **Email**: provider status (emailingagents or Resend), the inbox address, live or test mode, webhook status. A Test email button that asks for an address.
3. **WhatsApp**: mode and connection, the QR code to scan when pairing is needed with three plain steps, today's limit and whether it is paused and why.
4. **Calls**: provider, number, live or test mode, a Test call button that asks for a phone number.
Setup also lists the webhook URLs with Copy buttons under a "For developers" fold.
(Editing secrets from the browser is a separate, later feature. In this pass, Setup is read-only status plus the existing tests and the QR, with clear instructions for what to put where.)

## Details (secondary, from Today)
Keeps the existing dashboard content (funnel, per-channel table, per-step conversion, replies by hour, meetings, cost per meeting, errors, policy-block reasons, speed to lead) and the analyst chat, retitled in plain words, off the main navigation.

## What the backend must provide (add what is missing, keep existing routes working)
- `GET /admin/conversations?status=&channel=&q=&limit=&offset=`: people with latest item, status chip, counts. 
- `GET /admin/conversations/:leadId`: person header plus the merged timeline (events across channels, drafts from approvals, handoff, bookings, research), normalised into typed items (message, email, call, system, draft) with time, channel, direction, author (ai, human, lead), plain-language labels and honest dry-run flags.
- Existing routes for approve, reject, reply, handoff resolve, dnc, import, intake, status, dashboard, whatsapp status and qr stay, and the new UI calls them.
- `GET /admin/setup`: per-step state for the Setup page (booleans and plain-language details; never secrets).
- A per-person "usable channels with reasons" in the conversation response, to drive the reply box.

## Done means
- The four screens above are the whole main UI; old pages are removed or redirect.
- Verified in a real browser at desktop and 375 px widths, in light and dark, with screenshots checked by the engineer.
- No inline scripts, no innerHTML with outside text, CSP unchanged, all admin routes still behind the token.
- Tests updated and extended; whole suite green.
- docs/UI.md and docs/START-HERE.md rewritten for the new screens.
