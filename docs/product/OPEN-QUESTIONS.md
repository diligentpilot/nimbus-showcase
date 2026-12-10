# Open questions for Prakhar

Owner: PM. Date: 2026-11-25. Only decisions that are yours. Each has my recommendation and the cost of being wrong. Everything else is decided in the specs.

**Q1. When do the two clients need to be live with real leads, and can each run on their own isolated copy of the current system until the multi-tenant app is ready?**
Recommendation: yes, interim isolated legacy deployment per client in dry-run now, convert into workspaces at M3 (`MULTI-TENANCY-AND-ONBOARDING.md` section 11).
Cost if wrong: if they go live on the shared single-tenant server, one client's STOP list, settings and leads would mix with the other's (nothing is tenant-scoped today); if they wait for M3, you lose roughly 6 to 8 weeks of real feedback.

**Q2. Chat harness and wire format: accept whichever the research pick is, even if it constrains our UI?**
Recommendation: accept the researcher's pick unless it forces a hosted dependency; decide at the end of M0.
Cost: switching later means rewriting the streaming layer and all 11 block renderers (est 2 to 3 weeks).

**Q3. Are the two clients comfortable being on a shared platform (data in one Postgres, separated by workspace), or does either need a dedicated deployment for contractual or trust reasons?**
Recommendation: shared platform with strict isolation tests; offer dedicated only if asked.
Cost: a trust-driven demand for dedicated hosting after launch means per-client ops and breaks the self-serve story.

**Q4. Sign-in: email code first, Google fast-follow, no passwords. Agree?**
Recommendation: yes (justified in `MULTI-TENANCY-AND-ONBOARDING.md` section 2).
Cost: some owners expect "Continue with Google" at launch; it is 2 to 3 days of work in M6 and can be pulled forward if the clients ask. Passwords later would add a reset flow and breach surface.

**Q5. Workflow builder in v1: template-based step editor (M5) rather than a visual drag-and-drop canvas?**
Recommendation: step editor with simulation first; canvas only after a client asks for branching the editor cannot express.
Cost: a canvas first costs 3 to 4 extra weeks on the critical path for something the two clients will not use on day one; if a competitor-driven demo needs it, you may lose a sales conversation.

**Q6. WhatsApp: Meta Cloud API as the self-serve default, Baileys (linked phone) only for your two launch clients and only where they already use it?**
Recommendation: yes. Baileys is one session per workspace on a 1 GB VM and carries ban risk for automated use; Cloud API needs a Meta business verification (days) and approved templates.
Cost: if Baileys is the default for strangers, you take on ban incidents and RAM limits; if Cloud API is required for the clients, their start slips by Meta approval time.

**Q7. Email sending for tenants: each workspace connects its own domain (Resend or emailingagents), or you offer a shared managed sender at first?**
Recommendation: own domain required in Shadow and later; a shared sender only for dry-run test emails to the owner. Today emailingagents sends from its shared domain (`docs/START-HERE.md`), so a bad tenant would hurt everyone's deliverability.
Cost: shared sender is faster to start but one tenant's complaints can blacklist all; own domain adds DNS setup friction (about 1 hour per client).

**Q8. Who carries compliance responsibility, and do you want a lawyer's review of terms, privacy, and the consent/DND flow before self-serve opens (M6)?**
Recommendation: yes, a one-time review of terms, privacy notice and DPDP/TRAI wording before M6; clients sign that they own consent and DND scrubs (the runbook says the checklist is operational guidance, not legal advice).
Cost: skipping it exposes you as platform operator to liability for tenants' consent mistakes; doing it adds cost and about 2 weeks of calendar time, not engineering.

**Q9. Is DND/suppression per workspace only, or should a STOP also suppress that person for every workspace on the platform?**
Recommendation: per workspace in v1 (a person unsubscribing from business A has not left business B); add a platform-wide registry later only for the public national DND list.
Cost: platform-wide suppression is safer for the person but means holding a cross-customer phone list and is a privacy/legal question; per-workspace risks a person who said stop to A being contacted by B, which is legal but may be reputationally bad.

**Q10. Pricing and billing intent: free during onboarding with usage metered, and when do you want money collected?**
Recommendation: free for the two clients and the first 10 self-serve workspaces, metering from day one, billing (Razorpay for India) after M6.
Cost: charging too early blocks learning; charging too late means the free tier absorbs LLM, voice-minute and WhatsApp costs with no cap (token budgets and caps in M6 limit the loss).

**Q11. Public self-serve timing and brand: is M6 (open sign-up) a goal for this year, and is there a product name/domain for the platform and auth emails?**
Recommendation: stay invite-only until the two clients have been in Shadow for 2 weeks without incident; pick a name and domain by M1 because the auth mailer and workspace webhook URLs need a stable host (sslip.io is a third-party name that can stop resolving, per `docs/START-HERE.md`).
Cost: changing domain after clients have configured webhooks means re-pointing every provider (Meta, Bolna, Cal.com, Resend).

**Q12. Who is on call and what is the support promise to the two clients (hours, response time, who answers when the AI misbehaves)?**
Recommendation: you personally, working hours IST, 4-hour response, with Pause as the client's own first remedy and an incident log; no 24x7 promise.
Cost: an unspoken expectation of 24x7 coverage for a system that contacts real customers is the most likely cause of a bad first incident and a lost client.
