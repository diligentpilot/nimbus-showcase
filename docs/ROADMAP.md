# Nimbus: product and go-to-market roadmap

Prepared 29 Nov 2026 for handover to Antigravity. Inputs: a Product Manager pass, a GTM strategist pass, and a read of the actual codebase. Sections 2 and 3 describe what exists; everything after is proposal. Facts that were not verified against a primary source are marked **[VERIFY]**.

---

## 1. Summary and recommendation

**Where we are.** Nimbus is a chat-first AI outreach platform that already works end to end for 2 hands-on clients in India (an HVAC business in Delhi, a pharma distributor in Jaipur): WhatsApp, email and Hindi voice agents, run from a conversation, with preview before sending and honest diagnosis when something does not send.

**The problem to solve.** It is built around two clients. To reach 20+ customers it must become repeatable: faster to start, less bespoke, cheaper to run, safe on official channels, and sold on a clear outcome.

**Recommendation in five lines**
1. **Pick one wedge, not breadth:** appointment- and quote-driven local service businesses in India (clinics, home services, coaching, real estate), with B2B distributors as the proof case. Sell "no lead goes cold", not "AI outreach platform".
2. **Fill the first and last mile before adding channels:** lead capture and instant reply on new leads, then reminders, reviews and reactivation. These are cheap, low-risk and extend the wedge.
3. **Start the official WhatsApp Business API work immediately** (applications have lead time; see the risk table), because paying customers cannot depend on a QR-paired phone. Part of the official adapter already exists in the codebase.
4. **Defer Instagram, Gmail and ad management.** Do read-only ads and lead-source connections first. Revisit when customers pay for them.
5. **Make it sellable:** playbook templates, onboarding wizard, plans with usage limits, billing, observability, and a second tested voice vendor.

**How the two inputs differ, and the call made here.** The PM ranks lead capture and instant-reply first (cheapest, highest pull). The GTM strategist ranks the official WhatsApp API first (the trust unlock). Both are right on different clocks: the official-API *applications* start now because they are waiting time, while the *engineering* of lead capture and playbooks ships first (Section 7, "Now").

---

## 2. What exists today

### 2.1 In one paragraph
Nimbus is multi-tenant. A business owner signs up, gets a workspace, and talks to **Nimbus**, a persistent AI companion. Nimbus builds and manages **agents**: saved multi-step sequences (message, email, call, wait) with a schedule window, an audience and per-agent sending rules. A plain runner loop (no AI deciding sends) executes them every 5 seconds across **WhatsApp, email and voice**. Trust features are built in: preview before sending, edit-in-place, honest "why didn't it send", an activity log. It runs on one GCP VM with Supabase Postgres.

### 2.2 The product surface
| Area | What it does |
|---|---|
| **Sign-up and workspaces** | Own auth (scrypt passwords, sessions, CSRF), workspaces, roles (owner, admin, member, viewer), invites, API keys, per-workspace encrypted settings. |
| **Nimbus (chat home)** | One continuous companion per user with visible memory. Streaming chat, one decision card per action, an Activity popover ("working on"), a job ledger for multi-step asks, suggestion chips that adapt to state. |
| **Agents** | List with status (Working, Finished, Paused, Needs attention), channels, health, spend. Detail page with Overview, Activity, Steps, Settings. Owner switch "Ask me before sending / Send on its own". |
| **People** | Contacts with CSV import, add by chat, timeline, conversation and call transcript drawer, take over / hand back. |
| **Inbox** | WhatsApp, email and call threads in one place; replies and handoffs. |
| **Integrations** | WhatsApp (QR pairing), Email (EmailingAgents per workspace, Resend fallback), Voice (managed by the operator). Truthful states: Connected, Waiting for scan, Not connected, Managed by us. |
| **Activity** | Every send, skip, hold and heads-up with its reason. |

### 2.3 What Nimbus can do (about 40 tools)
- **People:** add_contact, import_leads, search_leads, list_leads, mark_do_not_contact, get_conversation, who_needs_me, pipeline_summary.
- **Agents:** propose_agent, test_run_agent (Preview), launch_agent, update_agent (edit in place), pause / resume / archive_agent, merge_agents, find_duplicate_agents, get_agent, list_agents, set_agent_autonomy.
- **Sending rules:** set_sending_mode (free or guarded), set_honor_opt_outs, explain_hold, why_not_sending, check_readiness, channel setup status.
- **Reliability:** a job ledger (persistent task state), blocker resolvers, a repetition guard, incident capture with replay, diagnose_job, report_gap, and claim grounding (statements about sent, running or enrolled are checked against the database before the owner reads them).
- **Safety model:** every outbound-changing tool needs a human decision on a card (button or typed yes, applied server-side). The model can never approve its own action.

### 2.4 Channels
| Channel | State | Notes |
|---|---|---|
| **WhatsApp, unofficial** | Live | Baileys; the owner pairs their own phone by QR. Fast to start, but ban risk and no templates. New-number ramp of 5 a day is a warning, not a block. |
| **WhatsApp Cloud API, official** | Adapter exists in the first-generation engine (`src/channels/whatsapp.ts`: templates outside the 24-hour window, webhook signature check, phone normalisation). **Not yet connectable per workspace from Integrations.** | The biggest unlock on the roadmap. |
| **Email** | Live | EmailingAgents inboxes provisioned per workspace from one key paste (pod, inbox, limited key, webhook); per-workspace unsubscribe; SPF, DKIM and DMARC still to be verified on the first real connect. Resend as fallback. |
| **Voice** | Live; first two real test calls placed | Sarvam voice-agent campaigns (Hindi and other Indian languages). Per-workspace voice profiles (own app, connection and number) on one shared Sarvam account. Results, transcripts, do-not-call detection and booking extraction arrive by webhook. |
| **Telegram** | Operator only | Approval bot from the first-generation engine. |

### 2.5 Capabilities inherited from the first version (an India B2B outreach engine)
- **Policy gate:** DNC and suppression, DND registry, consent, contact window, touch caps, a conversational fast lane for replies. In the current product these became owner-controlled warnings ("free mode"); STOP is honoured by default.
- **Strategist and writer (Gemini on Vertex):** reply triage, draft writing, playbook-driven cadences, qualification extraction.
- **Inbound speed-to-lead:** webhook routes for website forms and Meta lead ads (`/webhooks/leads`, `/webhooks/meta-leads`). The lead is called within seconds, acknowledged on WhatsApp or email, qualified on the call and offered a booking. Documented in `docs/SPEED-TO-LEAD.md`; **not yet a self-serve per-workspace setup.**
- **Cal.com booking webhook**, company-page research, analytics, unsubscribe endpoints.

### 2.6 Reliability and quality
- **Preflight:** the real runner and rules run in a throwaway database to predict exactly what will happen before launch (ready, ready with heads-up, will not work).
- **Test coverage:** a scripted "Nimbus bar" of 65 scenarios (100% passing, plus a 26/26 truthfulness check), about 1,150 root tests, tenant-isolation tests, a smoke test, and an optional hourly canary (built, switched off).
- **Operations docs:** `docs/team/HOW-IT-WORKS.md`, an engineer-loop doc, incident capture with replay.

### 2.7 Known gaps
- WhatsApp is unofficial: a number can be banned.
- No billing, plans, usage metering or per-workspace limits.
- No template or playbook library and no use-case onboarding; every agent is built from a chat.
- Voice has no Calls view or recordings in-product. Sarvam's voicemail detection classified the first two test calls as voicemail.
- One VM, one region; database TLS uses no-verify; no staging environment; no restore drill.
- Instagram, Google Ads, Meta Ads, Gmail inbox reading and a CRM or Sheets connector do not exist.
- The responsibility note (legal) is a draft that needs a lawyer.
- India compliance (TRAI, DLT, DPDP consent) is the owner's responsibility today; see Section 8.

---

## 3. Use cases the current build already supports
1. **Lead follow-up:** call, then WhatsApp, then email for inbound leads from forms or Meta lead ads.
2. **Reminders:** appointment and recurring reminders on a schedule window.
3. **Payment and reorder follow-ups** to a customer or distributor list.
4. **Outbound introductions** to an imported or pasted list, with replies handled and escalated to the owner.
5. **Voice reminders and qualification calls** in Hindi and English with extracted outcomes.
6. **Agencies** running several client businesses (workspaces) under one login.

---

## 4. Positioning, wedge and who to sell to

**One sentence a stranger would pay for:** "Tell Nimbus in chat who to follow up with, and it chases every lead on WhatsApp, email and a phone call in Hindi until they reply or book, with a preview before anything sends."

**Wedge options considered**
- **A. Lead-chasing for appointment businesses** (clinics, dental, aesthetics, home services such as the HVAC client). Job: reach every inbound lead within 5 minutes, then nurture for 14 days. Outcome metric: booked visits per 100 leads (target +20 to 30% from the same ad spend).
- **B. Payment and order follow-up for B2B distributors** (the pharma client). Job: collect outstanding invoices, reorder reminders, scheme broadcasts. Outcome: days of sales outstanding down, repeat orders up.
- **C. Reseller engine for agencies.** A channel, not a first wedge.

**Pick: A, with B as the proof case.** Inbound leads already exist (no list-building problem), speed-to-lead is easy to measure, the voice plus WhatsApp combination matters most here, and A is generic enough that ad and Instagram connectors plug in later as lead sources. Do not lead with "AI ads": it is a crowded, different buyer and a different product.

### 4.1 ICP shortlist (India SMB first)
| ICP | Trigger event | Buyer | Current alternative | Why switch |
|---|---|---|---|---|
| Clinics (dental, derma, fertility, physio) | Running Meta or Google ads, leads going cold | Owner or clinic manager | Receptionist, spreadsheet, Interakt or WATI broadcasts | Calls leads back in Hindi in minutes and books slots |
| Home services (HVAC, cleaning, repair) | Seasonal peak, AMC renewals | Owner | Phone calls, WhatsApp by hand | Renewal and repeat-service reminders |
| Real estate (brokers, small builders) | Site-visit campaign, large unqualified lead dump | Sales head | Telecallers, a CRM | Qualifies and pushes site visits |
| Coaching and education | Admission season, enquiry surge | Founder or admissions head | Counsellors, AiSensy | No-show and fee follow-up |
| B2B distributors (pharma, FMCG, hardware) | Collections stress, new scheme launch | Owner or accounts head | Salesman visits, spreadsheet | Outstanding-payment and reorder follow-up |
| Agencies that resell | Need a service line to retain clients | Agency owner | Manual work, resold WATI | One chat runs many client workspaces |
| D2C | Abandoned carts, COD confirmation | Growth head | WATI, AiSensy, Interakt (strong, Shopify-native) | **Weak fit. Skip.** |

**Target mix for the first 20 customers:** about 10 appointment and quote businesses, 6 distributors, 4 agencies or solo marketers. Priority order: clinics, home services, distributors, then agencies. Skip D2C and enterprise.

---

## 5. Competitive landscape
| Area | Strong players | Gap Nimbus can own |
|---|---|---|
| WhatsApp marketing and automation (India) | AiSensy, WATI, Interakt, Gupshup. Entry plans roughly INR 1k to 3k a month plus Meta fees **[VERIFY: third-party blogs, figures conflict]** | Broadcast and flow-builder tools you must configure; no outcome ownership, no voice |
| Instagram DM automation | ManyChat, Interakt | Commodity keyword-trigger tools; a poor place to differentiate |
| AI voice agents in India | Sarvam (about INR 3 to 3.5 a minute), Bolna (about INR 5.5 a minute self-serve), Vapi globally **[VERIFY on vendor pages]** | Developer platforms; an SMB owner cannot configure one |
| AI ads tools | Many, including Google's and Meta's own automation | A separate buyer and a crowded space; not a Nimbus gap |

**The gap.** Nobody sells "a follow-up employee you manage by chatting", combining WhatsApp, email and voice with preview before sending and an owner-decides model. Incumbents sell tools; Nimbus sells a result. Voice in Indian languages bundled with WhatsApp is the sharpest edge. Caveat: Interakt and WATI are adding AI agents quickly, so this edge may be 6 to 12 months wide.

---

## 6. Evaluation of the founder's ideas and the ideas added

Scores 1 to 5, higher is better (for effort, higher means easier; for policy safety, higher means safer).

| # | Idea | Pull | Effort (solo plus AI) | Policy safety | Fit | Verdict |
|---|---|---|---|---|---|---|
| 1 | **Lead capture** (hosted form, embed snippet, webhook, Sheets and CSV import) *(added)* | 5 | 5 | 5 | 5 | Do first. The funnel top Nimbus lacks; much of it exists in the lead webhooks. |
| 2 | **Instant reply on new leads and missed-call follow-up** *(added)* | 5 | 4 | 4 | 5 | Do second. Strongest ROI story. Speed-to-lead logic already exists. |
| 3 | **Official WhatsApp Business API** *(founder's list)* | 5 | 3 | 3 | 5 | Mandatory to scale. Start applications now; ship the engineering in "Next". |
| 4 | **Review requests and reactivation playbooks** *(added)* | 4 | 5 | 4 | 5 | Pure templates on the existing engine. Cheap and demo-friendly. |
| 5 | **Appointment and payment reminders with booking** *(added)* | 4 | 4 | 4 | 4 | Strong for both ICPs. Start with reminders; skip payment collection. |
| 6 | **Gmail connector** *(founder's list)* | 3 | 3 | 2 | 3 | Defer. Restricted-scope verification plus a security assessment is a real cost. Email through EmailingAgents already works. |
| 7 | **Instagram auto-DM** *(founder's list)* | 4 | 3 | 2 | 3 | Valuable for D2C and creators, not the current ICPs. Gated by Meta app review. Later. |
| 8 | **AI Meta Ads** *(founder's list)* | 3 | 2 | 2 | 2 | Later. Spending customers' money is high risk. Start with a read-only lead-source connection. |
| 9 | **AI Google Ads** *(founder's list)* | 3 | 2 | 3 | 2 | Same. Read-only reporting first; apply for a Basic developer token early (cheap). |

Skip SMS (DLT makes it heavy) and Telegram (low pull). **Overall point:** all four founder ideas are more channels or surface area, but customer pain is in the first mile (capture the lead) and the last mile (close the loop). The added ideas come first because they are cheap and extend the wedge.

---

## 7. Phased roadmap

### NOW (0 to 4 weeks): make the 2 clients stick and make the product repeatable
1. **Playbook templates, five to start:** lead follow-up, quote chaser, appointment reminder, review request, payment reminder. Parameterised agent templates that Nimbus proposes in chat. *Metric: new workspace to first sent message in under 10 minutes.*
2. **Lead capture:** hosted form and embeddable snippet, per-workspace lead webhook (reuse `/webhooks/leads` and `/webhooks/meta-leads`), CSV and Sheets import with field mapping. *Metric: share of workspaces with one or more leads auto-ingested.*
3. **Instant reply on a new inbound lead** (productise the speed-to-lead flow per workspace). *Metric: median first response under 2 minutes.*
4. **Usage metering and plan limits** (messages, voice minutes, agents, LLM tokens). *Metric: every workspace has a visible meter.*
5. **Observability:** per-workspace send, fail and ban-signal dashboard, error alerts, a daily digest to the founder.
6. **Start platform applications in parallel (waiting time is free):** Meta business verification, a WhatsApp BSP or Cloud API account, a Google Ads developer token (Basic).
7. **Voice follow-ups:** a Calls view (time, person, duration, outcome, summary, transcript, recording link via Sarvam's recording endpoint) and tuning of voicemail detection.
8. **Reliability basics:** verified database TLS, a tested backup and restore, a staging environment.

### NEXT (1 to 3 months): leave unofficial WhatsApp, open to the first 20
1. **Official WhatsApp Cloud API per workspace:** embedded signup, template creation and sync, 24-hour window tracking in the engine, quality-rating and tier monitoring. *Outcome: no new customer is on Baileys.*
2. **Missed-call and inbound handling:** telephony webhook to WhatsApp follow-up.
3. **Appointment and payment-reminder playbooks** with a booking link (Cal.com webhook exists).
4. **Self-serve billing** (Razorpay, INR, GST invoices, free trial). *Metric: first 10 paying workspaces.*
5. **Onboarding wizard:** pick the business type, connect a channel, import contacts, launch a playbook. *Metric: sign-up to launch above 40%.*
6. **Review and reactivation campaigns.**
7. **Second voice vendor** behind an abstraction (for example Bolna) as a tested fallback.

### LATER (3 to 6+ months), gated on the metrics above
- Instagram DM, only if customers ask and app-review lead time is accepted.
- Read-only Google and Meta Ads reporting, then AI-suggested changes the owner approves.
- Gmail connector, only if customers insist and the audit is funded.
- Playbook marketplace and a proper agency or white-label mode.
- Retire Baileys for non-pilot customers (set a hard date).

---

## 8. Platform and compliance risk table
Rates and rules change often. Everything below must be re-checked on the primary source before it is relied on.

| Channel | Rules that can sink us | Facts as researched | Confidence |
|---|---|---|---|
| **WhatsApp, official** | Business-initiated messages outside the 24-hour window need an approved template. Billing is per delivered message by category and country. | Per-message pricing since 1 Jul 2025; free-tier and utility-in-window charges and India marketing rate changes reported for late 2026 and Jan 2026. Reported India rates: marketing about INR 0.86 to 1.09, utility about INR 0.115 to 0.145, sources conflict. [Meta pricing](https://developers.facebook.com/docs/whatsapp/pricing). **[VERIFY on Meta's India rate card]** | High on structure, low on exact rates |
| **WhatsApp AI policy** | Business Solution Terms bar "general-purpose AI assistants" from the Business API (effective 15 Jan 2026). Business support and sales bots remain allowed, at Meta's discretion. | [TechCrunch](https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform), [respond.io](https://respond.io/blog/whatsapp-chatbot-policy-2026). Keep Nimbus framed as a business-task agent. | Medium |
| **WhatsApp, Baileys (unofficial)** | Violates WhatsApp terms; bans are common for outbound at scale and take the customer's number down. | General knowledge, no source found. Keep only for pilots, with explicit risk acknowledgement. | Medium |
| **Instagram DM** | Needs instagram messaging permissions through Meta app review and business verification for others' accounts. 24-hour window (a Human Agent tag extends it to 7 days for human replies only). No cold DMs. | [Overview](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview), [policy](https://developers.facebook.com/docs/messenger-platform/policy/policy-overview). **[VERIFY Instagram-specific rate limits]** | Medium |
| **Meta Marketing API** | Advanced access needs app review and business verification. | Not verified. [Docs](https://developers.facebook.com/docs/marketing-apis). **[VERIFY]** | Low |
| **Google Ads API** | Developer token starts at test access; Basic allows production accounts with a daily operation cap; Standard needs audits. Free at every level. | [Access levels](https://developers.google.com/google-ads/api/docs/access-levels). | Medium |
| **Gmail API** | Reading mail uses restricted scopes: verification plus a CASA security assessment, repeated every 12 months, several weeks. Cost not found. | [Verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification). | High on process, unknown on cost |
| **India: TRAI and DLT** | DLT registration and recorded consent apply to SMS and RCS. Promotional calls have their own TRAI rules (140-series numbers and a consent register were reported). Commentary says WhatsApp is outside TRAI and DLT, but no official text was found. | [TRAI regulation](https://trai.gov.in/sites/default/files/2025-02/Regulation_12022025.pdf). A 2026 amendment was reported but **its final text was not read. [VERIFY with a lawyer before scaling voice.]** | Medium to low |
| **India: DPDP Act** | Reported: rules notified Nov 2025, consent-manager framework from 13 Nov 2026, core notice-and-consent duties from 13 May 2027. TRAI and DPDP consent are separate obligations. | Secondary sources only. **[VERIFY dates with a lawyer.]** | Low to medium |

**Tension with the "owner decides, we warn" philosophy.** For the owner's own contacts, warning works. On official channels, Meta enforces template approval, the 24-hour window and quality ratings technically. Recommendation: the product enforces only what the platform itself rejects (for example no free text outside the window) and warns on everything else. Keep the one-time responsibility acknowledgement and state that DPDP and TRAI consent are the sender's duty. For outbound voice, consider a hard block on numbers on the DND registry; both inputs flagged this as a liability.

---

## 9. Product work needed to be generic
**Build**
- **Templates and playbooks:** versioned, parameterised agent templates and an industry picker. The single biggest enabler.
- **Onboarding:** a wizard to the first sent message with sample data.
- **Billing and plans:** Razorpay, INR, GST invoices. Three plans on contacts and messages. WhatsApp and voice costs passed through or bundled with a clear cap, since they vary by category.
- **Usage limits:** per-workspace caps on messages, voice minutes, LLM tokens and agents. An LLM-cost cap per workspace is essential. Existing daily budget logic can be exposed as plan limits.
- **Multi-tenant safety:** a strong base exists (isolation tests as a release gate). Add rate limits that survive restarts, secrets rotation, a per-workspace kill switch and audit log.
- **Observability:** structured logs per workspace, delivery and failure rates, queue depth, LLM cost per workspace, alerting.
- **Email deliverability:** warm-up and sending-domain setup.

**Cut or defer:** per-person private Nimbus threads; custom voice setup UI (keep it operator-managed); Gmail, Instagram, ad management, SMS and Telegram; bespoke work for the two clients (move them onto playbooks); the legacy admin UI.

**Infrastructure.** One VM is a single point of failure. Before more than about 5 paying workspaces: managed backups with a tested restore, verified database TLS and a second instance or a rehearsed recovery. Cap customers at about 10 until then.

---

## 10. Pricing and packaging hypotheses (all untested)
- **Starter, INR 2,999 a month:** 1 workspace, WhatsApp and email, 1 active agent, 500 contacts.
- **Growth, INR 7,999 a month:** all channels, 5 agents, 100 voice minutes included.
- **Agency, INR 19,999 a month:** 10 client workspaces; white-label at INR 1,500 per extra workspace.
- **Setup fee, INR 10 to 25k** including a hands-on first agent; heavily discounted for the first 5 customers in exchange for a case study.
- **Voice:** cost plus about 30% (Sarvam about INR 3 to 3.5 a minute plus telephony, roughly INR 5 to 6 to the customer) **[VERIFY]**.
- **WhatsApp:** Meta's rate plus a markup buffer, because published rates conflict.
- **Outcome-based test:** INR 300 to 500 per booked appointment for clinics only.

**How to test:** quote 10 prospects at the Growth price and log objections; offer two of them setup-fee-plus-lower-subscription and compare; check whether the existing two clients accept a price rise. Success: 3 of 10 say yes at INR 5k or more a month.

---

## 11. Distribution (solo founder)
**Top channels**
1. **Founder-led outbound using Nimbus itself**, so every outreach is a live demo. Target clinics and distributors in Delhi and Jaipur.
2. **Partner agencies:** ad agencies and CA or IT freelancers who already sit on the leads; Agency tier plus revenue share.
3. **Use-case pages and a demo video** (for example "AI lead follow-up for dental clinics in Hindi"). Slow to pay back; start but do not depend on it.

Deprioritise communities and marketplaces until there are proof assets.

**90-day plan**
- **Days 1 to 30:** collect proof data, build 3 use-case demos, contact 15 prospects a week (60 total), hold 4 demos a week.
- **Days 31 to 60:** close the first 3 paid customers, sign 2 agency partners, publish 2 case studies.
- **Days 61 to 90:** reach 5 to 8 customers, each agency partner brings 1 client, publish 4 use-case pages.

**Weekly targets and metrics:** 15 outreach messages, 4 demos, 1 pilot started. Track reply rate, demo-to-pilot rate, time to first message sent, week-4 retention.

### 11.1 First-5-customer playbook
1. Pick one vertical.
2. Offer a 14-day pilot on their real leads; set up the first agent for them.
3. Show the preview card to the owner. Approve-before-send is itself a selling point.
4. Report weekly: contacted, replied, booked.
5. Convert at day 14 with the setup fee waived in exchange for a case study.

### 11.2 Proof assets to start collecting now from the two clients
Leads received, time to first contact, contact rate, reply rate, bookings or orders, voice connect rate, opt-outs and complaints, staff hours saved. Record a baseline for the weeks before Nimbus even from spreadsheets. Produce a one-page before-and-after case study per client, one 90-second screen recording and a quote. Get written permission to name them; otherwise anonymise and keep the numbers.

---

## 12. Decisions the founder must make
1. **Wedge or breadth?** Recommended: one wedge (local service businesses plus distributors) with playbooks; breadth after 10 paying customers.
2. **WhatsApp path.** Direct Cloud API with embedded signup, or through a BSP? A BSP is faster and handles onboarding at a markup; direct is cheaper but more work. Suggested: a BSP for the first 20 customers, direct later. Set a hard date to retire Baileys for non-pilots.
3. **Pricing model.** Subscription plus pass-through message costs, or bundled credits? Know per-customer WhatsApp and voice cost first.
4. **Does "never block" survive official channels?** Recommended split: enforce what the platform rejects, warn on the rest; hard-block DND numbers for voice.
5. **Ads and Gmail: now, later or never?** Recommended: later, read-only ads reporting, no Gmail until a customer pays for it. Also decide when to bring in a human for support and compliance review.

---

## 13. Reuse map: what in the codebase to build on
| Roadmap item | Existing code or doc to reuse |
|---|---|
| Official WhatsApp | `src/channels/whatsapp.ts` (Cloud API adapter), `src/channels/registry.ts` (per-workspace channel registry), `src/workspaces/channels.ts` (Integrations connect handlers) |
| Lead capture and instant reply | `src/ops/leads-intake.ts`, `src/ops/meta-leads.ts`, `src/inbound.ts`, `docs/SPEED-TO-LEAD.md` |
| Booking | `src/ops/calcom.ts` |
| Playbook templates | `src/agents/*` (agent model, templates, runner), `src/playbook.ts`, `src/assistant/tools/agent-builder.ts` |
| Plan limits and budgets | Agent daily budget logic in `src/agents/store.ts`; add per-workspace plan limits |
| Voice (Calls view, second vendor) | `src/voice/*`, `src/channels/sarvam.ts`, `docs/team/VOICE.md` |
| Email provisioning pattern for other connectors | `src/settings/ea-connect.ts` and the per-workspace connect handler |
| Quality gate for every new feature | `npm run test:bar`, `npm run test:isolation`, `docs/team/BAR.md` |

---

## 14. Open uncertainties
Not verified against primary sources: exact Meta India WhatsApp rates; Meta Marketing API review rules; Instagram-specific rate limits; TRAI rules for promotional voice calls and any 2026 amendments; DPDP dates; the cost of Gmail's security assessment; competitor prices (third-party blogs). The pricing in Section 10 and the 90-day numbers in Section 11 are hypotheses, not data. The Product Manager pass read only part of the decisions log and the GTM pass did not read the code; Sections 2, 3 and 13 are from the code and docs directly.

Related docs: `docs/team/HOW-IT-WORKS.md`, `docs/team/DECISIONS.md`, `docs/team/VOICE.md`, `docs/EMAILINGAGENTS.md`, `docs/SPEED-TO-LEAD.md`, `docs/team/BAR.md`.
