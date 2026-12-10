# GTM / agentic-sales UI landscape and recommended UI for a "solve any small-business problem" platform

Author: Researcher A. Date of research: 2026-11-25. Scope: 24 products. All facts carry a URL; items I could not verify are marked **unverified**. Most vendor UIs are behind logins that I did not and could not enter (no accounts created, no forms submitted), so "UI facts" come from public marketing mock-ups, docs, changelogs and press. Public mock-ups are not live product screens; treat them as the vendor's intended design.

Evidence grades used below: **[S]** = I saw the screen or read the vendor doc/changelog myself; **[P]** = vendor press/blog text; **[T]** = third party or search summary, lower confidence.

---

## 0. Identification of "Agaria"

**Confirmed by the user (coordinator message, 2026-11-25): "Agaria" = https://agaria.ai/** (AI outreach tool with the in-app agent "Gari"). Earlier guesses (Agara, Aaria, Aria) are dropped. First-hand evidence is in section 1.2: landing page text and screenshots via the built-in browser, /pricing, /faq, /privacy, all read 2026-11-25. I did not sign up, log in or submit anything, so the real app at /dashboard was not seen; the in-app screens I describe are the landing page's product mock-ups.

---

## 1. Product teardowns

Format: nav and home / chat vs forms vs canvas / workflows / approvals / leads and conversations / config / onboarding / pricing cues / distinctive.

### 1.1 Frontrunner (usefr.com, YC Fall 2026) - "Cursor for GTM"
Source: existing notes in `research_notes/Frontrunner GTM agents research/` (product_and_integrations.md, read from the site's JS bundle, 2026-11-14, demo data for a fictional "Acme"). Not redone.
- **Nav [S, demo]**: sidebar sections Projects (All Projects, Add project), Agents (All Agents, Add agent), System (Audience etc.), pinned "Bespoke signals".
- **Chat/canvas**: a Project has a "Message the project" chat box with "Add context" and "New canvas". Canvases are discrete work products with status "waiting"/"done" (for example "Intro drafts for the 14 warm accounts").
- **Workflows**: every agent = trigger (schedule, event, inbound, manual) + tool steps tagged read/reason/write; shown as agent library cards with trigger and tool chips, plus a "routine" schedule. No visual graph found.
- **Approvals**: "stage", "hold for the owner", canvases in "waiting"; formal approval docs not found.
- **Config**: 12-tile connector grid (HubSpot, Slack, Apollo, Clay, Gong, HeyReach, Instantly...), "docs" (ICP, qualification = business logic), "audiences" as row-count lists.
- **Pricing cue**: none public. Demo strings show "3 seats", "9 inboxes" (illustrative).
- **Distinctive**: Project = goal + chat + canvases + routine + docs; "compounding context".

### 1.2 Agaria (agaria.ai) - headline case study, the closest structural model to our brief
Sources (all fetched 2026-11-25): https://agaria.ai (text plus screenshots, **[S]**), /pricing, /faq (22 Q&As), /privacy (effective 2026-11-17). Terms page and docs not read; no public docs or changelog found. Real app (/dashboard) behind login: not entered. Mock-up screens are marketing, so real screens may differ.

**Positioning**: "One tool in place of a data vendor, a sequencer and a copywriter." Channels: LinkedIn and email only (FAQ). No WhatsApp or voice (not mentioned anywhere), which is our gap and our differentiator for India.

**Left rail and shell [S]**
- Workspace switcher top-left ("Northpoint"), collapsible sidebar, breadcrumb, and an **"Ask Gari"** button top-right on every page.
- Rail items: **Home, People, Companies, Inbox, Meetings**; then section **Campaigns** (+ Create Campaign, one row per campaign) and section **Lists** (+ Create List, one row per list). Campaigns and lists are user-named objects living in the rail, not a "Campaigns" page.
- No separate Settings, Workflow or Chat entry visible in the mock-up (settings and integrations presumably under workspace menu; **unverified**). Chat is Home plus the Ask Gari overlay, not a rail item.

**Home [S]**: greeting, large prompt box with example "Ask Agaria to find 300 leads in construction across Texas", a **mode selector ("Normal")**, "+" attach, quick chips **Find leads / Create a campaign**. Below: **Actions needed** (reply from a person; "4 leads are ready to run in <campaign>"), **Campaigns Running** (name, "Outreach on 46 leads"), **Upcoming meetings** (with "See all"). The landing hero is the same prompt box, so the sign-up funnel *is* the first chat message.

**Chat (Gari) [FAQ, **P**]**: Gari "has his own cloud computer where he can browse the internet and write and run code", works in the background or on a schedule, accepts almost any task in plain language (find leads, set up campaigns, draft replies, import contacts from a spreadsheet, sync customers from another tool, weekly report). Notable behaviours:
- **Connects tools by itself**: you paste an API key or login into a **secure box inside the chat**; Gari writes the integration code; keys go to an encrypted vault and are never shown in chat. ("Ask Gari to set up the integration" for CRMs.)
- **Learns skills**: show him a task once, he saves a reusable skill applied in every chat across the organisation.
- **Bring your own agent**: Claude, ChatGPT, Cursor, Claude Code, OpenClaw, "Grok bot" and Muse can connect and do the same work; "they ask before spending credits or contacting anyone". The hero shows a "Connect it with your agent" strip of agent logos. A Chrome extension handles LinkedIn (privacy policy).
- Metered: about 1 credit per Gari message.

**Contacts (People/Companies) [S]**: People table (name, title, company/industry tag, LinkedIn link), "18 people" count, search, **Add Leads**, **Ask Gari** inline. Each lead is verified against the brief on the company site and web, and **"you see why each one fits before you spend a message"** (fit tags). Fresh leads are found per campaign rather than reusing lists (FAQ).

**Workflow builder [S]**: a vertical **step sequence**, not a graph: Start, branch "Already connected on LinkedIn?" Yes/No, Connection request ("Send immediately"), "Wait for the lead to accept", LinkedIn message ("Send immediately", `{first_name}`, `{company_name}` placeholders), "Wait for reply (max 1 day)". Per-step send timing and waits are inline controls. Per-person personalisation is generated by AI rather than templated (FAQ).

**Conversations/Inbox [FAQ]**: one inbox for all email and LinkedIn replies across all connected accounts; agent follows up, can answer, flags leads ready for a meeting. **Meetings [S]**: List/Calendar toggle, "Ask Gari" inline, bookings appear on the calendar after "Gari drafts the answer, you press Send".

**Approvals [FAQ]**: default = Gari shows every message, invitation and reply and nothing goes out until you press Send, with edit beforehand. Optional "approve each lead and edit each message, or let Agaria send automatically once you trust it". Replies: automatic or "kept for review" (pricing page). Approval is a setting, not a separate queue page; it surfaces via the "Actions needed" feed.

**Configuration/sending [FAQ]**: connect many Gmail/Outlook mailboxes and LinkedIn accounts (including teammates'), sends are distributed across them from one dashboard; each LinkedIn account capped about 20-30 connection requests/day; email sent from the user's own mailbox, not a shared server. Integrations: LinkedIn, Gmail, Outlook (limited release), Google Calendar, HubSpot, Salesforce, Pipedrive, Attio, Close, Zoho, Breakcold.

**Analytics [S]**: one panel: Reply rate 18.3%, contacted 126, meeting booked 7, replied 16, contacted-no-reply 99, stopped 4. No dashboard page of charts is shown.

**Onboarding/pricing [S/FAQ]**: no card; 60 free credits (about 40 leads) and "real leads for your audience in your first session"; $99/mo for 600 credits (about 400 leads), unlimited campaigns, team invites, no seat limit stated; leads about 1.5 credits, email lookup about 0.3, phone about 1, sending and follow-ups free, extra credits $1 per 5, monthly credits do not roll over; credits out means searches/Gari stop but already-written messages keep sending. Enterprise: 3-month pilots with an agreed goal (e.g. qualified meetings per month) and **outcome-based pricing** (pay per booked meeting or positive reply). Subprocessors per privacy: Supabase, Fly.io, Cloudflare, Apify, Hunter, Tavily; AI via Anthropic (Claude) and a lead-fit scorer ("TypeSafe/Jev") with names stripped.

**What Agaria does that the others do not (observed)**
1. The *prompt box is the marketing page, the home screen and the only create flow*: campaigns and lists are created by chat or chips and then live as named items in the rail.
2. "Why this lead fits" shown *before* spending credits; cost-per-action is explicit in the credit model.
3. Credentials entered into a secure box in chat; the agent builds its own connector (Gari writes code on his own cloud computer). Most others use a fixed connector marketplace (Frontrunner, HubSpot).
4. First-class "bring your own agent" (Claude/ChatGPT/Cursor/Grok bot via connection) so Agaria is also a tool backend, comparable to Apollo's connectors.
5. Whole product in 5 rail items plus Campaigns and Lists; analytics is a single strip, not a dashboard.
6. Outcome-based pricing and pilots offered next to a $99 self-serve plan.
**What it lacks relative to our brief**: no WhatsApp or voice, no visible approvals queue page, no visible multi-workspace/roles UI beyond a switcher and team invites, no canvas/artifact panel, no generative cards documented, no visual workflow graph. These are our opportunities.
**Relation to Frontrunner**: Frontrunner = project-centred (goal + canvases + routines + docs) for GTM engineers; Agaria = object-centred (campaigns, lists, people) for operators. For small-business owners, Agaria's shape is nearer; Frontrunner's canvas and "waiting" status give the review surface Agaria lacks.

### 1.2b Pancake (pancake.ai) - added 2026-11-25 at the user's request
Sources (fetched 2026-11-25): https://pancake.ai (fetch summary plus one built-in-browser screenshot of the hero, **[S]**), https://pancake.ai/pricing (**[S]**). No docs or changelog read; no sign-up. The screenshot only showed the hero; UI details below come from the page's demo copy as summarised by the fetch tool (**[T]-grade for layout**).
- **What it is**: "Infrastructure powering your revenue factory": a data and context layer ("GTM Brain") that merges CRM, event, product, website, billing and calendar data into one company table and one person table, adds dated, sourced market signals, and recommends a "Next best Play". It is a backend for agents first and a UI second.
- **UI (demo, [T])**: chat panel ("How can I help you today?", suggested prompts "Who should I contact today?", "Which lost deals can I reopen?"); data tabs Companies / People / Signals with filters; a "Live" feed ("Your CRM: 5 accounts updated"); Plays shown as runs ("Run Plays ... Live"). Demo chat input reads "Reply to Claude...", so the chat shown is Claude/ChatGPT/Codex, not a native assistant (**inference**).
- **Agent-first onboarding**: "Start free", or paste "Set up Pancake by reading https://pancake.ai/install.md and following its instructions" into Claude Code or Codex. Works with Claude, ChatGPT, Codex, "130+ tools".
- **Approvals**: no formal step described; the agent asks conversationally ("Want me to reach back out?").
- **Packaging [S]**: $99/mo **per workspace** (60,000 credits, rollover up to one month), tiers to $1,299; **unlimited teammates**; one sending account included, extra $39/mo each; a second company/brand needs a second workspace; White Glove $3,000/mo with a GTM engineer; trial 7 days/30,000 credits, card required; building Plays and messages free, searches and lookups metered; credits run out = searches pause, no overage.
- **Differs from Agaria**: Agaria = native chat-first app with objects in the rail; Pancake = headless data layer that lives inside someone else's chat. Both price in credits, but Pancake bills per workspace with unlimited seats and makes plays and messages free.
- **Differs from Frontrunner**: Frontrunner = own project/canvas/routine workspace with agent library; Pancake = unified identity-resolved data model (no double-pitching) plus Plays; neither shows a native approvals page.
- **Distinctive**: identity-resolved person/company tables with provenance and dates as the product; install-by-agent onboarding; workspace-as-billing-unit.

### 1.3 Artisan (Ava 2.0)
Sources: https://www.artisan.co/blog/artisan-launches-ava-2-0-first-autonomous-ai-bdr (2026-05-26, **[P]**); https://www.artisan.co/llms-full.txt (**[P]**); search summaries (**[T]**: G2 listing, reply.io review).
- Ava 2.0 launched 26 May 2026 as a rebuild with "approval gates wherever you want them", tone and call-to-action locks, escalation rules.
- Reported UI (**[T]**, unverified at screen level): chat to set up campaigns and pull analytics; an "emails pending approval" view; campaigns view; deliverability dashboard; Slack carries replies and bookings; native dialer (Ava does not place AI calls).
- Pricing cue: credit/volume-based, scoped by lead volume, mailboxes and dialer seats.
- Distinctive: approval is a per-campaign autonomy setting (auto vs hold).
- G2 4.1 / 51 reviews, and a Reddit comment "It's not as hands-off as they want you to believe" (**[T]**): autonomy marketing outruns reality, so approvals must be first-class.

### 1.4 11x (Alice, Julian)
Source: https://www.11x.ai/ (fetched 2026-11-25, **[S]**, marketing only). Alice = outbound (email and social), Julian = inbound voice and chat; platform menu groups Data and Lead Generation, Outreach and Workflows, Analytics and Deliverability, Research and Messaging, Inbound Handling. Features named: Sequence Builder, Smart Replies, Playbooks, Knowledge Base. No chat UI, approval step or pricing found publicly; a "The new 11x" banner exists but its content was not read. In-app UI **unverified**. Takeaway: positioned as a "digital worker" per function, not a chat shell.

### 1.5 Clay
Sources: https://university.clay.com/docs/sculptor (**[S]**, undated); https://clay.com/blog/claygent-builder (2026-05-07, **[S]**); changelog entries via search (May and June 2026, **[T]**); https://www.pravinkumar.co/blog/clay-agent-led-plays-sculpt-launch-2026 (third-party recap of Clay's Oct 8 2026 Sculpt event, **[T]**).
- **Home**: a large open text box on app.clay.com home = Sculptor chat; "Chat with Sculptor" button inside any table. Table (spreadsheet) remains the main work surface.
- **Chat to artifact**: describe the table; Sculptor proposes a workflow (integrations, enrichments, conditions); "Continue" adds enrichments and creates the table. Analyze mode answers questions about a table and exports to Notion/PDF.
- **Safety**: Sandbox Mode when changing an existing table (test before production, May 2026 per changelog, **[T]**); credits are shown before spend; free tests.
- **Claygent Builder**: natural language to prompt, test suites across models, deploy to many tables, versioned with rollback.
- **Workflows**: new visual canvas (branch, loop, run code, call agent) in beta; run tracing per record (**[T]**).
- Pricing cue: credits plus actions. Distinctive: chat is a builder of a table, not a conversation transcript; sandbox-before-apply.

### 1.6 Unify
Sources: https://www.unifygtm.com/changelog (**[S]**); https://unifygtm.com/product/plays (**[T]**).
- Jun 24 2026: reintroduced as "Claude for Outbound Sellers": build lists, enrich contacts and write sequences through a series of prompts. May 26 2026: Plays webhook actions. Apr 2 2026: PostHog signals. Mar 2 2026: "Assign Owner" node.
- **Workflows**: Plays = a trigger (signal) chained to nodes (enrich, agent research, assign owner, sequence enroll); node-based builder. Sidebar and approval UI not documented in the changelog (**unverified**).
- Pricing (**[T]**, conflicting): per-seat tiers reported ($20 and $60). Takeaway: even a signal/workflow-first product repositioned toward prompt-first.

### 1.7 Attio (Ask Attio)
Sources: https://attio.com/help/reference/attio-ai/ask-attio/chat-with-ask-attio.md (**[S]**, undated help); changelog entries (Apr 29, Jul 28, Aug 25, Sep 23 2026, **[T]**).
- **Home**: chat box at top of Home ("Ask anything..."). Sidebar "Chats" list with "+" to start. Cmd+K then "Ask Attio", or type and press Tab. Entry points on record pages, notes, calls, workflow editor, iOS Home tab. "Open in full page" option; context-aware (open record prioritised).
- **Composer**: `/` saved prompts, `@` mention records, lists, users; auto-suggestions.
- **Approvals [S]**: every write is a confirm card: records "Create/Update/Deny"; email "Save as draft / Deny / Send" and "cannot send emails without approval"; web search asks Allow/Deny; objects/attributes approved as a group, not partially; workflows are reviewed then published. Tool-call UI is minimal ("Searched web: 6 results").
- **Workflows**: canvas editor; "describe a workflow and Ask Attio builds it"; auto-layout and retry older run against live version (Jul 2026, **[T]**). Voice dictation (Aug 2026, **[T]**).
- Distinctive: the best example of chat embedded in a record-centric app, with explicit write-confirmation cards. Available on all plans.

### 1.8 Amplemarket (Duo)
Sources: https://www.amplemarket.com/blog/duo-inbox (2026-01-14, **[S]**); search summaries (**[T]**).
- Duo Inbox drafts every reply inside the Unibox: "Every reply is a draft. Nothing is sent automatically." Sources used for a draft are inspectable; "Scenarios" act as playbooks (pricing, competitor, objections) with a view of which are in use or stale.
- Campaigns land in a queue for one-click approve/edit/dismiss (**[T]**). No conversational Duo UI described (**unverified**).
- Distinctive: draft-with-sources and a Scenarios library as the human-controlled policy layer.

### 1.9 Apollo (AI Assistant, Vibe GTM)
Sources: search summaries of Apollo newsroom (Mar 4 2026 AI Assistant; Feb 2026 Claude connector; Apr 2026 ChatGPT app; Sep 2026 ApolloNEXT GTM Harness) (**[T]**); Apollo help centre pages returned 403 (not read).
- AI Assistant covers research, list building, workflow config and content in one place; free plan limited to 5 chats per cycle, 10 messages per chat (**[T]**). Apollo also ships as a connector/app in Claude and ChatGPT, an MCP server and a CLI.
- Takeaway: the incumbent database vendor is putting itself inside other vendors' chat UIs (**distribution via third-party chat is a pattern**). Native UI details **unverified**.

### 1.10 HubSpot Breeze
Sources: https://www.hubspot.com/company-news/fall-26-spotlight (updated 2026-09-16, **[S]**); constellationr article (2026-09-16, **[S]**).
- Breeze Assistant repositioned as the "front end" of the platform: you state a goal; it assigns agents and returns proposals, reports, campaign plans grounded in CRM context. Prospecting Agent tracks 40+ signals, builds a buying group, drafts outreach. Deal Progression turns transcripts into CRM updates and drafts with "one click approval". Agent Hub (enable/monitor), Agent Builder (natural language, Pro/Enterprise), Breeze Studio marketplace of 20+ agents (**[T]**). Layout details **unverified**; credits-based pricing cue (**unverified**).
- Distinctive: assistant produces *deliverables* (plans, reports), not just answers; a central hub to manage agents.

### 1.11 Salesforce Agentforce
Source: https://developer.salesforce.com/blogs/2025/10/build-and-optimize-agents-with-new-agentforce-360-features (Oct 2025, **stale >12 months**; summarised via search **[T]**).
- Agentforce Builder: one workspace with a natural-language **Canvas** (document-like, expandable blocks), a **Script** view (Agent Script, syntax highlighting, validation) and an assistant chat; simulations give plain-language step summaries. 2026 changes **unverified**.
- Distinctive: two views of the same agent (prose for business users, code for control).

### 1.12 Lindy
Source: https://www.lindy.ai/ (2026 footer, **[S]**).
- Entry = prompt box "The job you want me to start on". Role templates (Account Manager, Bookkeeper, Executive Assistant...) each with responsibilities, first job, tools. "Routines" on a schedule (7am brief, Friday invoice chasing). Works inside Slack, Gmail, text/iMessage, Calendar.
- **Approvals [S]**: outside-impact actions wait for approval; lookups do not; trust ladder "asking first" to "end to end"; audit logs on Enterprise.
- **Pricing [S]**: Free $50 credits for 7 days; Team $29.99 per user per month incl. 3,000 credits; about 1 cent per credit; per-person spend caps; one shared Lindy per workspace; every active user billed.
- Distinctive: the "hire an employee" metaphor and staged trust. Closest in spirit to "any small-business problem".

### 1.13 Relevance AI
Source: https://relevanceai.com/docs/changelog.md (entries dated Jan to Nov 2 2026, **[S]**).
- **Invent** (Sep 3 2026) is a chat agent that creates/edits agents, tools, workforces, knowledge tables, triggers, evals; runs scheduled routines (Routines panel with Templates tab, Sep 17); spawns **subagents shown as cards in chat** (Sep 11); draws Mermaid diagrams in chat with Diagram/Code tabs (Sep 25); can approve an MCP tool "for one chat for 24 hours" (Oct 2).
- **Tasks page** with Approvals / Escalated / Errors views, timeline chart, alarms (May 29, Oct 20). Slack Approve/Reject buttons (Jan 19, Nov 2). Home page 14-day task-health bar (Sep 17). Trigger status page (Sep 25).
- Distinctive: an operations inbox with three queues (approval, escalation, error) is a first-class page.

### 1.14 Regie.ai
Source: search summaries (Auto-Pilot launched Jan 2024; TechCrunch Feb 2025) (**[T]**, **stale**). Setup starts by connecting a CRM; Regie decides per touch whether AI acts or a rep gets a task. No 2026 UI information found; UI **unverified**. Low value for UI decisions.

### 1.15 Day.ai
Sources: https://day.ai (fetched 2026-11-25, **[S]**); TechCrunch 2024-06-20 (**stale**).
- Marketing page shows an agent card model: name, job title, "reports to", description, list of skills, each skill with a trigger (weekday schedule, "new email") and an output destination (Slack DM, email); a diagram groups agents under the people they serve. "Company brain" with four parts: data, knowledge, chat, automation. Chat layout, nav and pricing not shown. In-app UI **unverified**.
- Distinctive: agents as org-chart teammates with explicit triggers and outputs.

### 1.16 Rox
Sources: search summaries of rox.com and Contrary Research (Oct 2026), AWS blog (**[T]**); GA article rox.com/articles/rox-is-now-generally-available (body dated Sep 16 2025, page metadata Nov 24 2026; inconsistent, **[S]**).
- "Command" (Command Center) is a conversational interface with `@` mentions of accounts, emails, notes, transcripts; coordinates parallel agents (**[T]**). Other named modules: Monitor, Research, Plays, Outreach, Meet, Opportunities, Autofill. Surfaces: web, Slack, MCP/API, mobile, Microsoft 365, Chrome extension (**[T]**). Approvals and pricing **unverified**.

### 1.17 Sierra
Source: https://sierra.ai/blog/redesigning-agent-studio-around-ghostwriter (2026-11-02, **[S]**).
- Agent Studio rebuilt around **Ghostwriter**, an agent that builds agents: it sees the journey/simulation/dashboard you are on; each piece of work is a chat-style **session** holding conversation and changes until reviewed and merged; sessions can be shared or forked; **Projects** group related agents with shared data and channels; side-by-side change comparison; Preview Chat and Simulations; **release governance with required approvals and controlled rollouts**. Left nav not described (**unverified**).
- Distinctive: "Git for agent changes" (session, diff, test, merge) in a chat shell.

### 1.18 Decagon
Source: search summaries of decagon.ai/product/aop (**[T]**). Agent Operating Procedures (AOPs) are natural-language procedures compiled to structured logic; Watchtower is always-on QA with criteria written in natural language and templates (Feb 2026). UI **unverified**. Distinctive: SOP-as-prose is the workflow.

### 1.19 Intercom Fin
Sources: https://www.intercom.com/blog/procedures-simulations-updates (Feb 2026, **[T]**); fin.ai/service (**[T]**).
- Train, Test, Deploy, Analyze "flywheel". Procedures (written instructions) plus Simulations (AI-suggested tests, "Run all" regression). **Fin Operator** configures and tests any Fin feature on your behalf and "brings it to you for approval before anything goes live" (**[T]**, **unverified** against UI). Distinctive: an operator agent that sets up the product itself, with approval-before-live.

### 1.20 ChatGPT (Tasks, Work/Agent), Claude (Projects/Artifacts/Cowork), Grok - chat-first references
- **ChatGPT**: Scheduled tasks hub launched 2026-06-17: a "Scheduled" page in the sidebar lists tasks and next run times, with pause/edit/delete; replaces Pulse (Engadget, **[S]**). Plan limits Go 3, Plus 5, Business/Edu 10, Pro/Enterprise 15 (IT Brief via search, **[T]**). "ChatGPT Work" agent (July 2026) produces documents, spreadsheets, decks, Sites (**[T]**). Event-triggered tasks in Enterprise need an admin permission, off by default (**[T]**, Aug 25 2026).
- **Claude**: Artifacts tab in the sidebar; Cowork and Chat share one home for projects and artifacts (Sept 16 2026); artifacts can be edited and shared within an org, with viewers using their own connector access (https://support.claude.com/en/articles/14729249-use-artifacts-in-claude-cowork, **[S]**; release notes via search, **[T]**). Interactive charts and diagrams in chat (Mar 12 2026, **[T]**).
- **Grok**: sidebar was search, new chat, voice, Imagine, projects, history (undated review, **stale**). "Automations in Grok" (describe a job once; runs on schedule or when an email arrives) listed on x.ai/news dated July 16 2026 (**[T]**; the x.ai fetch returned 403, dates look inconsistent). Canvas for docs/apps since Apr 2025 (TechCrunch, **stale**). Project Config tab with instructions/automations (Aug 2026 third-party changelog, **[T]**).
- Common to all three: left rail of history plus projects, a single composer, a right-hand artifact/canvas panel, and a "Scheduled/Automations" page for recurring work.

### 1.21 Manus
Source: https://manus.im/blog index (fetched 2026-11-25, **[S]** for titles only): Projects (Dec 1 2025), Projects That Learn From Every Task (May 6 2026), Scheduled Tasks 2.0 (May 18 2026), Cloud Computer (Apr 30 2026), Plan Mode (Jul 22 2026), Branch (Jul 9 2026), Manus 2.0 with Automations (Sep 28 2026). A "Manus's Computer" live window where you watch and intervene is described only by a third-party guide (**unverified**). Distinctive: watchable agent computer; Plan Mode (show plan before acting); Branch.

### 1.22 Genspark
Source: search summaries (**[T]**). A "Super Agent" with one prompt box and a sidebar of output modules: Slides, Sheets, Docs, Developer, Designer, Chat, Inbox; "Claw" always-on cloud-computer agent (Mar 2026). Lesson: modules are *output types* in the rail, which is the opposite of our "packs" idea; useful as a counter-example.

### 1.23 Notion AI (Agent, Custom Agents)
Source: https://www.notion.com/blog/introducing-custom-agents (2026-02-24, **[S]**).
- Describe a job; the agent "writes its own instructions and wires up its tools"; triggers set in the description; shareable to workspace; per-agent permissions; admin controls on who can create agents and connect MCP servers; logged runs; undo of agent changes; credit usage dashboard with auto-pause at the limit. Credits from May 4 2026 (Business/Enterprise add-on).
- Distinctive: undo plus run log instead of pre-approval; credit dashboard as a UI element.

---

## 2. Synthesis

### 2.1 The common pattern and where products diverge
**Common pattern (seen in Agaria, Attio, Clay, Lindy, Rox, Relevance, Notion, Sierra, HubSpot, Frontrunner):**
1. Left rail with a small set of nouns (people, companies, inbox, meetings, campaigns/lists/projects) plus a workspace switcher.
2. Home = prompt box plus a "what needs you" feed. The prompt box is the primary verb; the feed is the primary noun.
3. Assistant is omnipresent: home box, "Ask X" button on every page, Cmd+K, context-aware (what you are looking at is prioritised).
4. Writes are proposals: confirm cards, drafts, staging, sandboxes. Autonomy is a dial (per campaign or per tool).
5. Recurring work lives on a separate "Routines / Scheduled / Automations" page (ChatGPT, Grok, Manus, Relevance, Lindy).
6. Credits rather than seats are becoming the meter (Agaria, Lindy, Clay, Notion, Artisan).

**Where they diverge:**
- *Workflow representation*: step list with branches (Agaria), node graph (Unify Plays, Clay Workflows, Attio, Relevance), prose procedure (Decagon AOP, Intercom Procedures, Salesforce Canvas), and "agent writes its own instructions" (Notion, Lindy). The 2026 trend is prose plus chat as the authoring surface, and a graph or list as the *read-only explanation*.
- *Canvas*: Frontrunner canvases (work products awaiting approval), Salesforce canvas (prose editor), Claude/ChatGPT artifacts (outputs). Most GTM tools have no canvas, just tables.
- *Autonomy default*: hold-for-approval (Amplemarket, Attio, Agaria) vs undo-after (Notion) vs staged trust (Lindy) vs governance with merges (Sierra).
- *Where the assistant lives*: inside the app (Agaria, Attio) vs inside other chat apps (Apollo in Claude/ChatGPT/MCP) vs in Slack (Artisan, Relevance, Sierra Ghostwriter).

### 2.2 Patterns to copy (7)
1. **Home = prompt box + "Actions needed" feed** (Agaria). Rows are things with a verb ("Derek replied", "4 leads ready"). Kill the dashboard-of-charts home.
2. **Context-aware assistant everywhere** (Attio, Sierra): "Ask" button on every screen, Cmd+K, `@` mentions of records, `/` saved prompts, the current record is auto-attached and visible as a chip.
3. **Every write is a proposal card with Approve / Edit / Deny** (Attio), with grouped approval for multi-item changes and a "send automatically from now on for this kind of action" upgrade (Lindy trust ladder, Artisan per-campaign autonomy).
4. **Sandbox/preview before apply, credits shown before spend** (Clay Sculptor sandbox, Claygent tests).
5. **One operations queue with three tabs: Approvals / Escalated / Errors**, plus notifications and Slack/WhatsApp approve buttons (Relevance Tasks page).
6. **Workflow = prose in chat, rendered as an editable step list with a run trace** (Notion, Attio, Agaria sequence, Clay run tracing). Graph canvas is optional and later.
7. **Scheduled page for recurring jobs** (ChatGPT, Grok, Manus, Relevance, Lindy): list, next run, pause/edit, last result.
8. **Provenance on every fact** (Pancake: every signal sourced and dated; Agaria: "why this lead fits"). Every lead/contact card shows source and date; supports trust and dedupe ("never pitch the same person twice").
Honourable mention: **Projects as a container** (Frontrunner, Claude, Grok, Manus, Sierra): goal + chat + outputs + schedule + docs. Map it to our "packs/workspaces" (section 3).

### 2.3 Patterns to avoid (5)
1. **Output-type modules in the rail** (Genspark: Slides, Sheets, Docs...). It does not scale to "any problem" and hides the goal.
2. **Autonomy claims the UI cannot back** (Artisan Reddit complaint, **[T]**). Never label something "autonomous" without a visible log and undo.
3. **Metering every chat message in the user's face** (Agaria about 1 credit per Gari message; Apollo free plan 5 chats). For a self-serve SMB product, charge for actions/outcomes, not for talking. Show cost before expensive actions only.
4. **Pre-approval-less agent actions with only undo** (Notion) for external sends. Undo does not exist for a sent WhatsApp message. Use it only for internal edits.
5. **Heavy graph builders as the entry point** (Unify/Clay/Relevance canvas) for non-technical owners. Also avoid a rail that mirrors the vendor's org chart (Platform, Data, Outreach, Analytics, as on 11x's menu).

### 2.4 Is a Grok/ChatGPT-style chat the right core for "any small-business problem"?
**Yes for the entry point, no as the only surface.** Reasoning:
- Evidence: the 2026 market has converged on prompt-first (Agaria, Clay, Lindy, Unify's "Claude for Outbound Sellers", HubSpot "front end of the platform", Notion, Attio). Chat is the only UI that can accept an unbounded problem set ("my customers pay late", "I need 3 plumbers"), which is the stated vision.
- But chat alone fails at: reviewing 200 leads, seeing what is running, approving at volume, and trust. Every product above pairs chat with tables, queues and feeds. So the model is **chat as the verb, structured screens as the nouns**.

How the parts fit:
- **Chat (centre)**: streaming markdown plus *generative UI blocks* (cards) rendered inline for anything that is data or a decision. Text for reasoning, cards for objects.
- **Generative UI cards**: each card is typed (lead table, approval card, plan...) and bound to a real record, so it stays live (status changes when approved). Cards are also the unit pushed to the Home feed, Slack and WhatsApp.
- **Artifacts/canvas panel (right, opens on demand)**: for work products you iterate on: campaign plan, drafts batch, playbook doc, a workflow step list, a report. Mirrors Frontrunner canvases and Claude artifacts. A canvas has a status (draft, waiting for you, approved, running) and a version history. Anything a card shows compactly can "Open in canvas".
- **Command palette (Cmd+K)**: navigation, "Ask", create-X, jump to record, slash prompts and `@` mentions (Attio). Also the home for Packs ("Run: Follow up unpaid invoices").
- **Packs**: a pack is a bundle of (a) data model slice, (b) skills/tools, (c) card types, (d) playbook defaults, (e) screens. The left rail is generic (Home, Chats, Contacts, Inbox, Automations, Packs/Apps, Settings); a pack contributes sections to Contacts/Inbox/Automations and a few card types, not its own top-level rail slot. GTM first = "Campaigns" and "Leads" lists appear under Contacts and Automations (as Agaria does). Later packs (Support, Finance follow-ups, Hiring, Ops) add lists and card types the same way. A pack-agnostic assistant picks skills by intent; user can pin a pack to a Project.
- **Projects (Chats grouped by goal)**: one project per problem ("Fill Q1 AMC renewals"), holding chats, canvases, a schedule and docs (Frontrunner/Grok/Claude pattern).
- **Risk to design out**: "ask me anything" invites out-of-scope requests. The empty state must show packs and concrete examples, and the assistant must say what it cannot do yet.

---

## 3. Recommended information architecture

### 3.1 Left rail (desktop) / bottom tabs (mobile)
Top: workspace switcher (name, plan, credit balance), "New chat", search (Cmd+K).
1. **Home** (default)
2. **Chats** (history grouped: Projects, Today, Earlier; pinned) 
3. **Contacts** (People, Companies, Lists; saved views) 
4. **Inbox** (conversations across WhatsApp, email, voice; "Needs you" filter)
5. **Automations** (Scheduled routines, Playbooks/Workflows, Run history)
6. **Approvals** (queue with tabs Approvals / Escalated / Errors; badge count)
7. **Packs** (GTM, then Support, Ops, Finance; install, per-pack settings)
8. **Settings** (Channels, Integrations, Playbook and safety, Team and roles, Billing/credits, Audit log)
Dynamic section under Contacts/Automations: user's Lists and active Campaigns (Agaria pattern). Bottom: help, profile, theme.
Note: BRIEF names Conversations, Workflow builder, Contacts/Leads, Configurations, Team/Settings. Mapping: Conversations = Inbox; Workflow builder = Automations; Configurations and Team = Settings.

### 3.2 Home screen
```
+---------+-----------------------------------------------------------+
| [WS v]  |  Good morning, Priya              [credits 412]  [Ask ⌘K]  |
| + New   |                                                           |
| Home    |   (✦) What do you want to get done?                       |
| Chats   |   +-----------------------------------------------+       |
| Contacts|   | Find 100 clinics in Pune that need AMC...      |       |
| Inbox 3 |   | [+] [Mode: Ask first v]              [send]    |       |
| Autom.  |   +-----------------------------------------------+       |
| Approv 5|   [Find leads] [Follow up on a quote] [Chase payments]    |
| Packs   |                                                           |
| ------  |   Needs you (5)                                           |
| Lists   |    o Ravi replied "send quote"      [Reply] [Approve]     |
|  Delhi  |    o 12 messages waiting for OK     [Review]              |
| Camps.  |   Running (3)   ● Pune clinics  46 contacted, 4 replies   |
|  Pune   |   Today/Upcoming  Site visit 4pm Ravi  [Open]             |
| Settings|   Setup checklist (2 of 5)  Connect WhatsApp  >           |
+---------+-----------------------------------------------------------+
```
Rules: prompt box first, feed second; the checklist replaces itself with a usage summary once done; "Mode" = Ask first (default) / Auto for low-risk / Plan only.

### 3.3 Chat screen (with canvas)
```
+--rail--+-------------- chat ---------------+------- canvas panel ------+
|        | You: find 100 clinics in Pune...  | Campaign plan  v3 [draft]  |
|        | ▸ Searched 3 sources (collapsed)  |  Audience: 100 clinics     |
|        | Assistant: Here is a plan.        |  Steps: 1 WhatsApp intro   |
|        | [Campaign plan card]  [Open >]    |         2 wait 2d 3 call   |
|        | [Lead table card: 100 rows, 8 sh.]|  Safety: quiet hrs, DND ok |
|        | [Approval card: 20 msgs]          |  [Approve] [Edit] [Dry-run]|
|        | [Approve][Edit][Skip]             | History | Comments         |
|        | [composer: @ / attach  Stop ⏹ ]   |                            |
+--------+-----------------------------------+----------------------------+
```
Chat behaviours to match ChatGPT/Claude (do not hand-roll; see `docs/research/chat-harness-oss.md`): streaming, stop/regenerate/edit, attachments, history, collapsible tool-call steps, keyboard shortcuts, mobile composer.

### 3.4 Other key screens (bulleted)
- **Contacts**: table with saved views; row drawer with timeline (messages, calls, notes, agent actions with "why"); bulk actions; "Ask" button pre-scoped to the selection; import (CSV, Google Contacts, WhatsApp contacts).
- **Inbox**: 3-pane (list, thread, customer card). Channel icon per message. AI draft shown above composer with "sources used" and Send/Edit/Discard (Amplemarket Duo Inbox). "Take over / hand back to AI" toggle per thread (Meta Business AI pattern). Filter chips: Needs you, AI handling, Waiting, Booked.
- **Automations**: three tabs: Routines (schedule list: name, next run, last result, pause), Playbooks (step list view generated from prose; read-only run trace per contact), Library (templates per pack). "Describe it in chat" is the primary create path; an "Edit as steps" view comes second; node graph is a later option.
- **Approvals**: tabs Approvals / Escalated / Errors, group by agent or campaign, bulk approve, per-row preview of exact message and recipient, policy reason shown ("blocked: DND list"). Maps to the existing `approvals` table and policy layer.
- **Packs**: cards with what it adds, what it needs connected, status. Per-pack setup checklist.
- **Settings**: Channels (WhatsApp, email, voice; test vs live banner as in the current UI), Integrations, Playbook (ICP, tone, offer, business hours; versioned as today), Safety (quiet hours, DND, suppression, daily caps, autonomy defaults), Team (invite, roles owner/admin/member/viewer), Billing (credits, per-user spend caps), Audit log.
- **Onboarding (first run, under 5 minutes)**: sign up, name workspace and business type, one chat message ("what is your business and what do you want?"), assistant proposes pack plus a 5-item checklist (connect WhatsApp number, add offer/FAQ, import contacts, set safety defaults, run a dry-run). Everything starts in *test mode* with a visible banner, and the first real send requires an explicit "Go live" card. Pattern evidence: Clay Sculptor home box, Lindy template-first, Agaria 60-credit free trial.

### 3.5 Generative UI components the assistant can render in chat
Each is a typed block with an ID bound to a record; blocks must also render as plain text fallback for WhatsApp/Slack/email.
1. **Setup checklist** (items, status, deep links)
2. **Lead/contact table** (columns, why-it-fits tag, select rows, "Add to list/campaign", pagination, count)
3. **Contact card** (summary, timeline snippet, next action)
4. **Campaign plan** (audience, channels, steps, volume/day, safety summary, cost estimate, Approve / Edit / Dry-run)
5. **Message draft(s) preview** (recipient, channel, body, personalisation vars, sources, Approve / Edit / Skip, batch mode)
6. **Approval card** (action, who/what/when, policy result, risk label, Approve / Edit / Deny, "always allow this kind")
7. **Conversation / reply card** (their message, AI draft, Take over)
8. **Call transcript** (audio, speaker turns, summary, outcome, "book meeting")
9. **Meeting / booking card** (time, attendee, calendar actions)
10. **Chart** (reply rate, funnel; small multiples; table fallback)
11. **Progress / run card** (live: "46 of 100 sent", pause/stop)
12. **Tool-call step list** (collapsed "Searched 3 sources", expandable, read vs write tagged as in Frontrunner traces)
13. **Cost/credit estimate** (before expensive actions)
14. **Connect card** (OAuth or QR for WhatsApp, status)
15. **Routine card** (schedule, next run, pause) and **Question card** (structured multiple choice instead of free-text follow-ups)
16. **Diagram** (workflow as steps; Relevance Mermaid-style)

---

## 4. Mobile and WhatsApp-first (India SMB)
Facts: Meta launched **Business AI** inside the WhatsApp Business app (Tools tab, "Your Business AI") for Indian SMBs: answers 24/7, trained on the business's FAQs and catalog, owner can take over or turn it off, all native Indian languages, UPI payments "starting soon". Meta announcement 2026-05-14 (updated 05-26) https://about.fb.com/news/2026/05/introducing-business-ai-on-whatsapp-for-small-businesses-in-india/ (**[S]**); Business Today dates the launch May 7 (**[T]**, conflict flagged). A "Meta Business Agent" rolled out July 7 2026 behind a waitlist (**[T]**). This is both competition for the support pack and proof of the handover UX owners accept.
Policy: WhatsApp Business API terms bar *general-purpose* chatbots from Jan 15 2026 (TechCrunch 2025-10-18, **[T]**); business support/sales bots remain allowed. **Implication: do not make WhatsApp the generic "ask anything" assistant channel via the Business API; use it for the business's customer conversations and for owner notifications/approvals. Keep the open-ended assistant in the app.** Legal reading **unverified**; check Meta's current terms before shipping.
Design implications:
- **Mobile-first web app (PWA)**; the owner's phone is the primary device. Bottom tabs: Home, Chats, Inbox, Approvals, More. Single column; cards are full-width; canvas becomes a full-screen sheet.
- **Approvals through WhatsApp/push**: Approve/Edit/Skip as WhatsApp quick-reply buttons to the owner (needs template messages outside the 24-hour window). Mirrors Relevance's Slack approval buttons and Lindy's iMessage/Slack surface.
- **Voice input** for the composer (Attio added dictation, Aug 2026); Hinglish and Indian languages in input and drafts; Devanagari and other scripts in tables and cards.
- **Low bandwidth**: skeleton cards, text-first fallbacks, small bundles, resumable streams.
- **Numbers and money in INR and Indian formats**; UPI payment links as a card later.
- **Compliance in the UI**: opt-in status, DND/TRAI flags, template-approval status per message; show "why blocked" (the existing policy layer). TRAI details **unverified** here (earlier notes could not read the PDF).
- Owner handover: per-thread "Take over" and "Hand back to AI" (Meta pattern); a daily 8am brief message (Lindy/ Relevance pattern) as the default engagement loop.
- Billing unit: price per **workspace** with unlimited teammates (Pancake) suits SMB multi-user shops better than per-seat; make plays/messages free and meter lookups/searches. Offer install-by-agent only as an optional power path, not onboarding.
- Pricing UI: credits in INR with a visible balance, per-user spend caps (Lindy), preload amounts; avoid per-message chat metering.

---

## 5. Risks and open questions
Risks:
1. **Everything-chat illusion**: chat cannot review volume or give trust; cards plus queues are mandatory. Mitigation: build the Approvals and Contacts screens early.
2. **Generative UI schema drift**: blocks need a versioned schema shared by backend and frontend, with plain-text fallbacks; otherwise old chats break. Depends on chat-harness pick.
3. **Scope creep to "any problem"**: assistant over-promises. Needs a capability registry and honest "not yet" responses; packs define scope.
4. **Autonomy trust gap** (Artisan reviews): default to Ask first; auto only per action type after N approved runs.
5. **Credits**: metering chat (Agaria) hurts adoption; unlimited chat with metered actions is a bet, **unverified** cost model.
6. **WhatsApp policy and Meta's own Business AI** compete in the support pack. Enforcement impact after Jan 2026 not verified.
7. **Evidence quality**: many 2026 details are search summaries; Apollo and HubSpot help pages were 403; Rox page dates inconsistent; Grok news page 403; Regie, Salesforce and Day.ai sources are stale; Frontrunner and Agaria in-app screens are marketing mock-ups, not live product.
Open questions for Prakhar / PM:
- - Rail naming: keep "Conversations", "Workflow builder" as in the brief, or adopt Inbox / Automations?
- Packs in rail or only inside Settings and Command palette? (recommended: not top-level)
- Default autonomy per channel for the two launch clients, and who approves (owner only or teammates)?
- Credits vs seats for pricing; test-mode as default for new workspaces?
- Do the two clients need Indian-language UI strings at launch, or only Indian-language message drafting?
- Should the right-hand canvas be v1 or ship cards-in-chat first, canvas second?

---

## Source index (selected, with dates)
- Agaria: https://agaria.ai and /pricing (2026-11-25, own fetch and screenshot)
- Frontrunner: `research_notes/Frontrunner GTM agents research/product_and_integrations.md` (2026-11-14); https://usefr.com/assets/index-pGkrWNMz.js
- Artisan: https://www.artisan.co/blog/artisan-launches-ava-2-0-first-autonomous-ai-bdr (2026-05-26)
- 11x: https://www.11x.ai/ (2026-11-25)
- Clay: https://university.clay.com/docs/sculptor ; https://clay.com/blog/claygent-builder (2026-05-07); https://www.pravinkumar.co/blog/clay-agent-led-plays-sculpt-launch-2026 (Oct 2026, third party)
- Unify: https://www.unifygtm.com/changelog (2026)
- Attio: https://attio.com/help/reference/attio-ai/ask-attio/chat-with-ask-attio.md ; https://attio.com/changelog/2026
- Amplemarket: https://www.amplemarket.com/blog/duo-inbox (2026-01-14)
- Apollo: https://www.apollo.io/newsroom (Mar to Sep 2026, via search)
- HubSpot: https://www.hubspot.com/company-news/fall-26-spotlight (2026-09-16)
- Salesforce: https://developer.salesforce.com/blogs/2025/10/build-and-optimize-agents-with-new-agentforce-360-features (2025-10, stale)
- Lindy: https://www.lindy.ai/ (2026)
- Relevance AI: https://relevanceai.com/docs/changelog.md (to 2026-11-02)
- Day.ai: https://day.ai (2026-11-25)
- Rox: https://rox.com/articles/rox-is-now-generally-available
- Sierra: https://sierra.ai/blog/redesigning-agent-studio-around-ghostwriter (2026-11-02)
- Decagon: https://decagon.ai/product/aop (via search)
- Intercom Fin: https://www.intercom.com/blog/procedures-simulations-updates (Feb 2026)
- ChatGPT: https://www.engadget.com/2196844/chatgpt-now-has-a-hub-for-scheduled-tasks/ (2026-06-17)
- Claude: https://support.claude.com/en/articles/14729249-use-artifacts-in-claude-cowork ; release notes https://support.claude.com/en/articles/12138966-release-notes
- Grok: https://x.ai/news (403; via search)
- Manus: https://manus.im/blog (titles, to 2026-11-20)
- Genspark: https://www.genspark.ai (via search)
- Notion: https://www.notion.com/blog/introducing-custom-agents (2026-02-24)
- WhatsApp India: https://about.fb.com/news/2026/05/introducing-business-ai-on-whatsapp-for-small-businesses-in-india/ ; WhatsApp chatbot policy: https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform
