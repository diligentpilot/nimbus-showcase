# Spike: assistant-ui inside our app (mock backend)

Date 2026-11-25. Author: lead frontend. Code: `web/src/components/chat/*`, mock in `web/src/api/mock/*`. Evidence was produced from the real implementation: Vitest, the built-in browser, and a Playwright run on production build with Chrome at CPU throttling (`web/scripts/spike-perf.mjs`).

## Versions (pinned exactly in `web/package.json`)
`@assistant-ui/react` 0.15.38 (pulls `@assistant-ui/core` 0.3.x, `store`, `tap`, `assistant-cloud` as a transitive dependency but we never create an `AssistantCloud`), `react` 19.3.1, `react-markdown` 10.1.0 with `remark-gfm` 4.0.1, Vite 8.3.8, Chrome (system) for the perf run.
We did NOT install `ai`, `@ai-sdk/react` or `@assistant-ui/react-ai-sdk`: the mock emits AI SDK UI message stream chunks (`text-delta`, `tool-input-available`, `tool-approval-request`, `data-*`) into our own `ChatStore` (`chat-store.ts`) and `useExternalStoreRuntime` renders them. Swapping to a real SSE backend means one `ApiClient.chat.stream` implementation that parses the same chunk shapes.

## Verdict: GO (assistant-ui stays; fallback not needed)
| # | Question | Result | Evidence |
|---|---|---|---|
| 1 | Approve / edit / deny round trip | PASS | Browser: asked "What drafts are waiting for my approval?", the stream produced a tool row and a `request_approval` tool call carrying `approval: {id}`; our `ApprovalTool` rendered the card; clicking Approve called assistant-ui `respondToApproval({approved, text})`, which reached `onRespondToToolApproval` in `runtime.tsx`, then `ChatStore.respondApproval` marked the card "Approved", started a continuation stream (tool row "Queueing the reply: Recorded in test mode" plus a success notice) and updated the Approvals queue in the mock API. Edit-then-approve travels in `text` (becomes `editedBody`). Tests: `chat.test.ts` "approval round trip" and "deny drops the draft"; `blocks.test.tsx` ApprovalCard approve, edit, deny. Browser run at CPU x6: approve round trip 414 ms. |
| 2 | Thread list on our own storage, no Assistant Cloud | PASS | `ExternalStoreAdapter.adapters.threadList` is fed from `ChatStore`, which reads and writes only `ApiClient.chat.threads.*` (mock: localStorage). `ThreadListPrimitive` and `ThreadListItemPrimitive` render the list, switch, rename and delete work through our callbacks. Browser: two conversations created, page reloaded, history popover listed both by title, clicking the older one restored its plan card with "Plan approved". Test: `chat.test.ts` "edit replaces later messages; regenerate re-runs; threads can be renamed and removed". |
| 3 | Bundle size and throttled performance | PASS with a size caveat | See below. |

Also exercised: streaming with tool rows, markdown, stop (Esc or button, message marked "Stopped"), regenerate, edit (replaces the message and drops later ones; branching/BranchPicker is NOT used), `/` and `@` menus (our own, not the unstable trigger-popover API), CSV attachment through a custom `AttachmentAdapter` with a preview, generative blocks as `data-<type>` parts through `MessagePrimitive.Parts components.data.by_name`.

## Q3 numbers (production build, 2026-11-25)
Gzip sizes (kB): chat engine chunk (`@assistant-ui/*`, `assistant-stream`, `assistant-cloud`) **139.7**, app `index` chunk **116.5** (React, router, query, Radix, shell), markdown chunk **47.5**, shared UI chunks 29.8 and 29.7, CSS 10.7, Geist fonts about 26 kB for latin only (woff2, fetched on demand). **All JS loaded on the first screen is about 363 kB gzip; all chunks total 383 kB.** This is above the 200 kB shell target in `VISION.md` section 7. About 190 kB of it is chat (engine + markdown) that is loaded eagerly because `ChatProvider` wraps the shell. Top follow-up: lazy-load `ChatProvider`, `AssistantPanel` and `ChatPage` behind the first open of the assistant and keep only a thin prompt box in the shell; that would bring the first screen near 190 kB.

Throttled run (headless Chrome, 390x844, CDP `Emulation.setCPUThrottlingRate`, local preview server so network is not throttled):
| CPU | Home ready | FCP | Long tasks at load (max) | First approval card after click | During 7 streamed turns |
|---|---|---|---|---|---|
| x1 | 936 ms | n/a | 0 (0) | 2262 ms (cold, first import of chat code) | 1 long task, max 126 ms |
| x4 | 1724 ms | 1096 ms | 3 (207 ms) | 1035 ms | 17 long tasks, max 175 ms |
| x6 | 1624 ms | 984 ms | 3 (230 ms) | 1342 ms | 19 long tasks, max 209 ms |
"First approval card" includes the mock's deliberate chunk delays (18 ms per word) and a 140 ms mock latency, so it is not pure render cost. The UI stayed responsive: no task longer than 230 ms at 6x slowdown, and typing and scrolling stayed live during streaming. Not measured: real mid-range Android hardware, real network, very long threads (hundreds of messages; assistant-ui has no virtualization by default), memory.

## Risks and notes
- assistant-ui is 0.x and churns; versions are pinned exactly and all imports are confined to `src/components/chat/*` (runtime, Thread, ThreadList, ApprovalTool, attachments, convert). `ChatStore`, the block renderers, actions context and the mock API are library-free, so a fallback to `@ai-sdk/react` `useChat` would replace only `runtime.tsx` and `Thread.tsx`.
- The external-store `ThreadMessageLike` converter carries our raw message in `metadata.custom.raw` for the action bar; `artifact` is reused to pass tool-row labels (see `convert.ts`).
- Experimental APIs avoided on purpose: trigger popovers, composer input history, interactables.
- Accessibility: Radix-based primitives and our labels; the per-message `aria-live` region is not yet wired (a `#chat-live` placeholder exists). No axe or screen-reader audit yet.
- The mic button in the composer is UI only (no recording, no speech).
