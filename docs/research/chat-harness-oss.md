# Chat harness: open-source comparison and pick

Researcher B. Date: 2026-11-25. Facts below came from the GitHub API, raw repo files (LICENSE, README, package.json), the npm registry, vendor docs, and one local spike (see "Spike"). Anything not checked is marked **unverified**. Star counts and push dates are from the GitHub API on 2026-11-25.

## 1. Recommendation (short)

- **Primary: `assistant-ui` (headless React primitives, MIT) + the Vercel AI SDK UI message stream as the wire format (SSE).** Embed, do not fork.
  Packages: `@assistant-ui/react`, `@assistant-ui/react-ai-sdk` (runtime adapter on top of `@ai-sdk/react` `useChat`), `@assistant-ui/react-markdown`, `ai` (server side only: stream helpers), `@ai-sdk/react`, `zod`. Optional: `streamdown` (Apache-2.0, streaming-safe markdown, used by Vercel's chatbot).
- **Fallback: `@ai-sdk/react` `useChat` + shadcn/ui "AI Elements" patterns (copy-in source) + `streamdown`, i.e. assemble the UI ourselves from copied components.** Same wire format, so the backend does not change if we swap UI layers.
- **Wire protocol: AI SDK "UI message stream" over SSE** (`data: {json}` chunks, header `x-vercel-ai-ui-message-stream: v1`, terminated by `data: [DONE]`). AG-UI is the credible alternative if we later need multi-framework agents; assistant-ui also has an AG-UI runtime (`@assistant-ui/react-ag-ui` 0.1.13), so the choice is reversible at the adapter level.
- **Do not fork** any of the full apps (LobeChat, Open WebUI, LibreChat, Onyx, Dify, etc.): licences, their own auth/DB/tenancy models, and different stacks make a fork more expensive than embedding.

## 2. Fork vs embed

| Type | Candidates | Verdict for us |
|---|---|---|
| (a) Headless / composable, embed | assistant-ui, Vercel AI SDK UI + AI Elements, prompt-kit, CopilotKit (+AG-UI), OpenAI ChatKit, streamdown | Right category. Our backend, DB, auth, tenancy stay ours. |
| (b) Full apps, fork | LobeChat, Open WebUI, LibreChat, Onyx, Dify, NextChat, big-AGI, AnythingLLM, Jan, Chainlit, Vercel chatbot template | Wrong category. Each owns its auth, DB, and data model. Use as UX reference only (section 6). |

## 3. Comparison table

| Project | Repo (stars, last push) | Latest version | Licence | Type | Fit |
|---|---|---|---|---|---|
| assistant-ui | github.com/assistant-ui/assistant-ui (13.4k, 2026-11-25) | `@assistant-ui/react` 0.15.38 (npm, modified 2026-11-22) | MIT | (a) | Best fit. YC-backed (README badge). |
| Vercel AI SDK | github.com/vercel/ai (28.2k, 2026-11-25) | `ai` 7.0.181, `@ai-sdk/react` 4.0.186 | Apache-2.0 (LICENSE file read; GitHub shows NOASSERTION) | (a) | Wire format + `useChat`. Vercel-backed. |
| AI Elements (Vercel) | github.com/vercel/ai-elements (2.5k, 2026-10-14) | `ai-elements` 1.9.1 | Apache-2.0 | (a) copy-in | **Being deprecated end of Nov 2026** (README warning), moving to shadcn/ui AI Elements (ui.shadcn.com/docs/ai-elements). Treat as pattern source. |
| shadcn/ui AI Elements | ui.shadcn.com/docs/ai-elements | no package, copy-in | shadcn/ui (MIT, unverified for this section) | (a) copy-in | Patterns: Chat, Message, Prompt Input, Tool, Confirmation, Plan, Reasoning, Sources, Model Selector, Suggestion, Task, Queue, Checkpoint. Page does not require AI SDK or Next.js. |
| Vercel chatbot template | github.com/vercel/chatbot (21.1k, 2026-11-03) | template | Apache-2.0 (file read) | (b)-ish | Next 16 + next-auth beta + drizzle + resumable-stream + streamdown (package.json). Good reference for persistence and resume; tied to Next. |
| CopilotKit | github.com/CopilotKit/CopilotKit (39.0k, 2026-11-25) | `@copilotkit/react-core` 1.90.2 (release v1.90.2, 2026-11-23) | MIT | (a) | Heavier framework with its own runtime. Strong generative UI and human-in-the-loop. Uses AG-UI. Cloud upsell. |
| AG-UI protocol | github.com/ag-ui-protocol/ag-ui (21.7k, 2026-11-24) | `@ag-ui/client` 1.0.5; spec 1.0 frozen (README) | MIT | protocol | Event protocol; agent is any HTTP endpoint taking `RunAgentInput` and streaming events. |
| prompt-kit | github.com/ibelick/prompt-kit (3.2k, 2026-09-28) | copy-in via shadcn CLI | MIT | (a) copy-in | Pure UI blocks (PromptInput etc.). No state, runtime, or persistence. |
| OpenAI ChatKit | github.com/openai/chatkit-js (2.0k, 2026-07-31); chatkit-python (395) | `@openai/chatkit-react` 1.6.1 | Apache-2.0 (repo), npm says MIT | (a) | Quickstart uses an OpenAI-hosted session and client secret. A self-hosted "advanced" backend exists via chatkit-python (unverified depth). Python server SDK, fixed visuals, OpenAI-centric. Poor fit. |
| LobeChat / LobeHub | github.com/lobehub/lobehub (86.1k, 2026-11-25; lobe-chat redirects here) | unverified | LobeHub Community License (Apache-2.0 plus conditions): commercial use OK unmodified; **a commercial licence is required to distribute a derivative work** | (b) | UX reference only. Cannot fork. |
| Open WebUI | github.com/open-webui/open-webui (159.5k, 2026-11-25) | unverified | "Open WebUI License" (BSD-3-style plus a **branding clause**: no removing/altering branding unless 50 or fewer end users in 30 days, or written permission, or enterprise licence) | (b) | Cannot white-label. Svelte + Python. Reference only. |
| LibreChat | github.com/LibreChat-AI/LibreChat (47.5k, 2026-11-25; danny-avila URL redirects) | unverified | MIT (GitHub API) | (b) | Node/React/Mongo. Closest in stack, but its own auth, Mongo, and data model. Reference. |
| Onyx (Danswer) | github.com/onyx-dot-app/onyx (33.5k, 2026-11-25) | unverified | MIT except `ee/` directories (Onyx Enterprise Licence) | (b) | Enterprise search product. Reference. |
| Dify | github.com/langgenius/dify (161.9k, 2026-11-25) | unverified | Modified Apache-2.0: **no multi-tenant service without written permission; must keep logo/copyright in frontend** | (b) | Disqualified for multi-tenant SaaS. |
| Mastra | github.com/mastra-ai/mastra (29.8k, 2026-11-25) | `@mastra/core` 1.86.0 | Apache-2.0 except `ee/` dirs (`core/auth/ee`, `agent-builder/ee`, `editor/ee`) | agent framework | Backend framework, not chat UI. Has AI SDK and AG-UI stream support (unverified detail). Our loop is custom, so skip. |
| LangGraph agent-chat-ui | github.com/langchain-ai/agent-chat-ui (3.3k, 2026-11-03) | n/a | MIT | (b) | **Archived.** Tied to LangGraph server. |
| Open Canvas | github.com/langchain-ai/open-canvas (5.5k, 2026-02-25) | n/a | MIT | (b) | **Archived.** Artifact UX reference only. |
| Chainlit | github.com/Chainlit/chainlit (12.5k, 2026-09-18) | n/a | Apache-2.0 | (b) | **Archived**, Python-first. Out. |
| NextChat | github.com/ChatGPTNextWeb/NextChat (89.0k, 2026-10-20) | unverified | MIT | (b) | Client-centric, not agentic. Out. |
| big-AGI | github.com/enricoros/big-AGI (7.2k, 2026-11-25) | unverified | MIT (GitHub API; unverified whether parts are non-MIT) | (b) | Power-user app. UX reference (branching, beam). |
| AnythingLLM | github.com/Mintplex-Labs/anything-llm (68.6k, 2026-11-24) | unverified | MIT | (b) | Own server and DB. Out. |
| Jan | github.com/janhq/jan (46.1k, 2026-11-23) | unverified | Apache-2.0 (LICENSE file) | (b) | Local desktop app. Out. |
| claude-quickstarts | github.com/anthropics/claude-quickstarts (21.2k, 2026-11-06) | n/a | MIT | samples | Reference only. Did not inspect individual quickstarts (unverified). |
| Claude Agent SDK open UI harnesses, shadcn.io/ai | not found or not checked | n/a | n/a | n/a | **Unverified.** Not evaluated. |

## 4. Scoring against our constraints (0-5, higher is better; my judgement from the evidence above)

Criteria weights in brackets. Scores for non-primary options are less deeply verified.

| Criterion | assistant-ui + AI SDK stream | AI SDK useChat + shadcn AI Elements (DIY assembly) | CopilotKit + AG-UI | ChatKit | LibreChat fork |
|---|---|---|---|---|---|
| Licence for SaaS [critical] | 5 (MIT) | 5 (Apache-2.0/MIT) | 5 (MIT) | 4 | 5 (MIT) |
| Own Node backend and DB, plain node:http [critical] | 5 (spiked server side) | 5 | 3 (own runtime concepts; AG-UI endpoint itself is plain HTTP) | 2 | 1 (Mongo, own auth) |
| Vite + React 19 + shadcn/Tailwind | 5 (peer react 18 or 19; shadcn-style components) | 5 | 4 | 3 | 1 |
| Tool-call UI and generative UI | 5 (per-tool renderers; data parts) | 4 (parts in `useChat`; we write renderers) | 5 | 3 (widgets, fixed schema) | 2 |
| Human approval cards in chat | 4 (see note) | 4 (AI SDK 7 has `tool-approval-request/response`, `addToolApprovalResponse`, `lastAssistantMessageIsCompleteWithApprovalResponses`: verified present in the installed package) | 5 | 3 | 2 |
| Edit / regenerate / stop / branching | 5 (BranchPicker, ActionBar edit/reload documented) | 2 (regenerate and stop exist; branching we build) | 3 | 3 | 4 |
| Thread list / multi-conversation | 5 (ThreadList primitives; we own storage via adapter) | 2 (we build sidebar) | 3 | 4 | 5 |
| Attachments (CSV) | 4 (attachment adapters) | 3 | 3 | 4 | 4 |
| Artifacts / canvas panel | 3 (we build panel; tool UI can open it) | 3 | 3 | 2 | 3 |
| Keyboard, a11y, mobile, theming | 4 (Radix-based primitives, unstyled so we theme; unverified audit) | 3 | 3 | 3 | 4 |
| Maintenance risk | 4 (daily commits, YC) | 4 | 4 | 3 (slower cadence, last push 2026-07) | 3 |
| **Total (of 55)** | **49** | **40** | **41** | **34** | **31** |

Note on assistant-ui approvals: the docs pages I fetched did not mention approvals or interrupts (not covered by the page fetched), but the README demo image alt text shows "an approval card that the user allows". Verify during the first spike that `addToolApprovalResponse` flows through `@assistant-ui/react-ai-sdk`. If it does not, drop to the plain `useChat` path and render approval parts ourselves (this is exactly the fallback).

## 5. Recommended architecture

```
Browser (Vite + React 19 + Tailwind + shadcn)
  <AssistantRuntimeProvider runtime={useChatRuntime({ transport: DefaultChatTransport({ api: '/api/v1/chat' }) })}>
    Thread / Composer / BranchPicker / ThreadList  (assistant-ui primitives, styled with our shadcn tokens)
    Tool renderers:  makeAssistantToolUI({toolName:'query_leads'}) -> <LeadsTable/>
                     'draft_message' -> <DraftCard/>, 'request_approval' -> <ApprovalCard/>, 'launch_workflow' -> <WorkflowCard/>
    Data parts: 'data-leadTable', 'data-chart', 'data-artifact' -> side panel (artifact/canvas)
        |  POST /api/v1/chat   {threadId, messages|last message}   cookie session -> {workspaceId,userId,role}
        v
Node 22 node:http   (src/server.ts routes /api/v1/chat)
  auth middleware -> workspace context -> load thread from DB (workspace_id scoped)
  createUIMessageStream({execute}) + pipeUIMessageStreamToResponse   [from `ai`, server-side only]
        |
        v
Custom agent loop (src/assistant/*, Gemini now, Claude later)
  model tokens        -> writer.write text-start/text-delta/text-end
  tool call           -> tool-input-start / tool-input-available / tool-output-available
  approval needed     -> tool-approval-request; stream ends; UI shows card; user click -> client sends
                         tool-approval-response in next POST; loop resumes (policy layer remains the real gate)
  generative blocks   -> data-<type> parts (typed, validated with zod)
        |
        v
Tools: query_leads, draft_message, request_approval (writes approvals row), launch_workflow
Persistence: on finish, save UIMessage[] (JSONB) per thread, workspace_id scoped (see pitfalls).
```

Our agent loop does not need `streamText` or any provider package from Vercel: the stream helpers accept chunks we write ourselves. Keep `ai` as a thin server dependency only.

## Spike (what I actually ran)

In the scratchpad (not the project): installed `ai@7.0.181`, `@assistant-ui/react-ai-sdk`, `@ai-sdk/react`, `zod`; ran a plain `node:http` server that uses `createUIMessageStream` and `pipeUIMessageStreamToResponse` and hand-writes `text-delta`, `tool-input-available`, `tool-output-available` and a custom `data-leadTable` chunk. Result: HTTP 200, `content-type: text/event-stream`, header `x-vercel-ai-ui-message-stream: v1`, SSE `data:` frames, ends with `data: [DONE]`. This confirms the server half works with no Next.js, no model call, and a custom loop. **Not tested:** browser rendering of assistant-ui in Vite, approval round trip, bundle size (I did not measure; unverified).

## 6. What to steal (UX, from reference apps; implement ourselves, do not copy code)

- LobeChat: model/agent picker in the composer, agent marketplace and prompt/skill library, topic grouping and pinning in the sidebar, plugin/tool toggles per chat.
- Open WebUI: slash-command prompt library (`/` in composer), conversation search and tags, "regenerate with other model", per-message token and timing info, file/knowledge attach via `#`.
- LibreChat: conversation search, presets, fork-from-message, branching switcher, artifacts side panel, rename and archive from sidebar.
- big-AGI: branching UI and side-by-side comparisons. Open Canvas: artifact side panel with versions and quick actions.
- Core extras: command palette (cmd+K), `cmd+shift+O` new chat, `Esc` to stop, up-arrow to edit last message, suggestion chips as empty state, per-chat token/cost footnote.

## 7. Pitfalls

1. **SSE behind Caddy:** Caddy streams by default for `reverse_proxy`, but set `flush_interval -1` on the chat route to be safe, disable `encode` (gzip) on `text/event-stream`, and send `Cache-Control: no-cache, no-transform` plus `X-Accel-Buffering: no` for any nginx or CDN hop. Send a comment heartbeat (`: ping`) every 15 s. Test through the real proxy, not just localhost. (Caddy specifics from general knowledge; **unverified** against a live Caddy.)
2. **Reconnect / resume:** AI SDK `useChat` supports resuming a stream, but it needs a server-side resumable store (Vercel's template uses `resumable-stream` + Redis, per its package.json). For two clients on day one: persist partial assistant message server-side at intervals and on disconnect so a reload shows what was produced; add true resume later. Make the agent run independent of the HTTP connection (continue and save if the browser drops), so tool side effects are not repeated on retry. Use idempotency keys on tool calls.
3. **Message persistence format:** store the AI SDK `UIMessage` shape (`id`, `role`, `parts[]`) as JSONB in a `chat_messages` table (`workspace_id`, `thread_id`, `seq`, `parent_id` for branching, `parts`, `metadata`). Do not store only text: tool parts and `data-*` parts must round-trip or old chats will render blank. Version the part schemas. Persist after `finish`, and store approvals in the existing `approvals` table with a foreign key to the tool call id.
4. **Approvals are UX, not security:** the policy layer must re-check on the server when the user's approval response arrives. Never trust the client's claim that a call was approved.
5. **Hydration:** we use Vite SPA, so there is no SSR hydration problem (this is a reason not to use Next). Keep streaming markdown from re-parsing everything each token (use streamdown or memoised blocks); avoid layout shift when tool cards expand; use `aria-live="polite"` on the streaming message only.
6. **Tenant isolation:** thread ids are guessable; every thread and message query must filter by `workspace_id` from the session context, never from the request body.
7. **Version churn:** `ai` is at 7.x and `@ai-sdk/react` at 4.x with `@assistant-ui/*` on 0.x. Pin exact versions and add a test that replays a recorded SSE fixture through the renderer. The AI Elements deprecation shows how fast this ecosystem moves.
8. **assistant-ui is 0.x:** expect minor breaking changes; wrap it in our own `ChatThread` component so the swap to the fallback is local.
9. Package name drift: the assistant-ui README installs `@assistant-ui/ai-sdk`, while I installed `@assistant-ui/react-ai-sdk` (1.4.25) from npm. Confirm the current name when scaffolding (unverified which is canonical).

## 8. Why not the others (one line each)

- Next.js-based templates (Vercel chatbot): we are Vite; we would reimplement the server half anyway. Useful as a reference for persistence and resume.
- CopilotKit: heavier (own runtime and provider, cloud upsell), more concepts than we need with a custom loop; reconsider if we need shared agent state or multi-framework agents. It is MIT and active.
- ChatKit: designed around OpenAI-hosted sessions and a Python server SDK.
- LobeChat, Open WebUI, Dify: licence blockers for a white-label multi-tenant SaaS (derivative-work licence, branding clause, multi-tenant ban).
- Chainlit, agent-chat-ui, Open Canvas: archived.

## 9. Open items to verify in the next spike

1. Render assistant-ui in a Vite app against the mock SSE endpoint above (stream, stop, edit, reload, branching, thread list with our own storage adapter).
2. Approval round trip through `@assistant-ui/react-ai-sdk`.
3. Bundle size of `@assistant-ui/react` plus markdown (not measured).
4. Whether assistant-ui's `ThreadList` can be driven entirely by our `/api/v1/threads` endpoints without Assistant Cloud (docs list a "Custom thread list" and "External Store Runtime", so likely yes; unverified).
5. Accessibility audit (axe) of the styled Thread.
