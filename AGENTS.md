# Standing rules for coding agents

You are working on Nimbus, a TypeScript/Node multi-tenant AI outreach platform (Postgres via PGlite in tests, React web app in /web).

HARD RULES
- Never open, print or search inside .env, .env.production or .env.admin or any file containing secrets. If you need a variable name, read .env.example.
- Never run a deploy, never SSH to the server, never call any real external service (Sarvam, Meta, Google, EmailingAgents, WhatsApp) from this machine. Tests use fakes.
- Never send a real message, email or call. No real phone numbers or emails in tests or fixtures.
- Never run the full test suite more than once per unit, and never run two heavy commands at once. Use ports 18000-18999 only.
- Work on the current branch only. Commit nothing unless I ask. Do not touch files outside the brief's scope. Do not refactor unrelated code.
- Tenant isolation is mandatory: every query on workspace data is scoped by workspace id. Any new route needs an isolation test.
- Owner-facing text is plain English, no jargon. Users decide who to message and when; the product warns and never blocks unless the platform itself rejects it.

DEFINITION OF DONE (run and paste real output, do not claim):
1. npx tsc --noEmit is clean.
2. Targeted tests for the new code pass.
3. npm run test:isolation passes.
4. npm run test:bar passes at 100%.
5. cd web && npx tsc --noEmit -p . && npx vitest run passes (if web files changed).
6. Report in under 250 words: what changed, files touched, what was NOT verified, decisions I may want to change.
