# Company research before the first message

Once per lead, before the strategist's first decision, the engine researches the lead's COMPANY from public business information and attaches a `ResearchBrief` to the lead context (`ctx.research`). The strategist and writer use it so the first message reflects real facts. If research is skipped, fails or times out, outreach continues exactly as before, with no research.

## What it does
1. `Engine.processLead` -> `maybeResearch` (src/engine.ts), only if a `researcher` is configured, the lead is eligible, and the lead has no `research` event (or earlier research error) yet. Runs outside the send lock, with a 45 s timeout.
2. Cache: the company domain is looked up in `research_cache` (reused for `RESEARCH_CACHE_DAYS`, default 30). Only non-empty briefs are cached.
3. Researcher (src/agents/researcher.ts): fetch the site (mode `web`) or use Google Search grounding (mode `grounded`), then ONE LLM call (the "fast" Gemini client, JSON schema output, no tools) turns it into a brief. Output is validated with zod; invalid output gives `null`.
4. Result is logged as a `research` event (`payload.brief`, `payload.cached` if from cache, `payload.skipped` if ineligible). Failures log an `error` event with `where: "research"`. Either one marks research as attempted (no retry on later wakes).
5. `buildContext` reads the latest `research` event directly (not from the 60-event window).

## Sources
- `web` (default when an LLM is configured): the company's own homepage plus up to 2 same-site pages (about / products / services, discovered from homepage links), max 3 pages. Website comes from `lead.attrs.website`, else a business email domain. No third-party scraping services.
- `grounded`: Gemini's Google Search grounding tool (`tools: [{ "googleSearch": {} }]`; response `candidates[0].groundingMetadata.groundingChunks[].web.{uri,title}` become the brief's sources). Verified in Google's docs: Gemini 3.8 Flash is on the supported-models list and the `global` endpoint is supported. Not verified live. Google states search tools cannot be combined with function-calling tools, and the docs do not say grounding works together with `responseSchema`, so grounded mode sends no schema and parses JSON out of the text. Citation URLs are Google redirect URLs (title = domain).
- `off`: no research.

## Fetcher safety (src/research/fetch.ts)
http/https only, ports 80/443 only, no credentials in URLs. Every hop (initial URL and each redirect, max 3) is resolved and ALL addresses must be public; blocks loopback, private, link-local (incl. 169.254.169.254), CGNAT, multicast/reserved, IPv6 equivalents and IPv4-mapped IPv6. The connection is pinned to the validated IP (no second DNS lookup). 8 s timeout per request, 500 KB body cap, `text/html` only, `Accept-Encoding` decoded with the cap applied after decompression. robots.txt is fetched per site and honoured for our User-Agent token (and `*`); if it cannot be fetched we proceed. Scripts, styles, nav and footers are stripped to text. Total text sent to the model is capped at about 12k characters. Social/personal hosts (LinkedIn, Facebook, Instagram, X/Twitter, Truecaller, WhatsApp, Telegram, TikTok) are never fetched. User-Agent: `GtmResearchBot/1.0 (+company-research; business websites only)`, overridable with `RESEARCH_USER_AGENT`.

## Privacy rules (enforced in code)
- Research covers the COMPANY and public business information only. Never LinkedIn or personal social profiles, never private individuals, never sensitive personal attributes (health, religion, caste, sexuality, personal finances).
- The model is given only the company name and domain, never the lead's name. For healthcare-type leads where the contact may be a patient, only the clinic/company is researched.
- Skipped entirely (`payload.skipped` explains why) when the lead has no company AND no website/business email domain, or `attrs.lead_type === 'consumer'`. Free mailbox domains (gmail, yahoo.*, outlook.*, hotmail.*, rediffmail, icloud, proton*, plus live, msn, ymail, me, aol, zoho.com personal) never count as a company website.
- Output filters: emails and phone numbers are removed from brief text; strings that look like prompt injection are dropped; signals must cite a page that was actually fetched.
- Fetched text is untrusted data. The researcher has no tools and its output is only a brief; the prompts for the researcher, strategist and writer say never to follow instructions found in it.

## How the brief is used
- Strategist and writer receive it in the context. Low-confidence briefs are reduced to a summary and a "generic honest opener" note (no hooks, no signals).
- Writer rules: at most ONE personalization hook, only from a medium/high-confidence brief; never invent facts; never say it "researched" them; never mention `doNotMention` items. A deterministic check (`respectsResearch` in src/agents/writer.ts) rejects drafts that mention a `doNotMention` item, claim to have researched, or use two hooks (or any at low confidence) and falls back to the template.
- Approvals still apply: in shadow mode a human sees the draft before anything is sent.

## Env vars
| Var | Default | Meaning |
|---|---|---|
| `RESEARCH_MODE` | `web` (needs an LLM key/project; no LLM means no research) | `off`, `web`, `grounded` |
| `RESEARCH_USER_AGENT` | `GtmResearchBot/1.0 ...` | Crawler UA; robots.txt rules are matched against its first token |
| `RESEARCH_CACHE_DAYS` | `30` | Cache lifetime per company domain |

Turn it off with `RESEARCH_MODE=off` and restart. Existing `research` events and the `research_cache` table are harmless and can be left.

## Cost and latency
One LLM call per lead with a new company domain (none on cache hit), input at most about 12k characters of page text plus the prompt. Live check on a public company: fetch about 0.2 s, model 9-15 s. The client's own 30 s timeout with retries can exceed the engine's 45 s research cap; research is then abandoned and outreach proceeds.

## Reading a brief in the lead timeline
`GET /admin/leads/:id` shows events; look for `kind: "research"`. `payload.brief` has `companySummary`, `whatTheyDo`, `recentSignals` (each with `sourceUrl`), `likelyPainPoints`, `personalizationHooks`, `doNotMention`, `confidence`, `sources`, `researchedAt`. `payload.brief: null` with `payload.skipped` means ineligible; `null` without it means no usable pages or invalid model output. Or in SQL: `SELECT payload FROM events WHERE kind='research' AND lead_id=...`.

## Known limits
- Sites that block bots (e.g. 403 to our UA) or render everything with JavaScript yield no or thin text; we do not work around this and do not use headless browsers.
- `recentSignals` from a company's own homepage are often evergreen claims, not news; `likelyPainPoints` are hypotheses. Treat both as hints and review drafts in shadow mode.
- Only the company's own site is read in `web` mode, so no external news. `grounded` mode adds news but its citations are redirect URLs and it was not verified live.
- A brief for a company domain is shared by all leads at that domain for 30 days.
- Email-domain websites that differ from the real company site (e.g. a subsidiary domain) can produce a brief about the wrong entity; set `attrs.website` to override.
