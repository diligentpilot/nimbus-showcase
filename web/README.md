# web: the agent-first app (React 19 + Vite + TypeScript + Tailwind 4 + shadcn/ui)

Mock-backed foundation. Design: `docs/design/THEME-BLUE.md`, `COPY-VOICE.md`, `/design` route. Chat spike: `docs/design/spike-assistant-ui.md`. Home: `docs/design/v2/home-welcome.html`.

Bundle rule: first-paint code (shell, Home) never imports `components/chat/index.ts`, `runtime`, `Thread` or blocks statically; `lib/bundle-guard.test.ts` enforces it.

## Commands (run inside `web/`)
```
npm install
npm run dev              # http://localhost:5173 (use --port 18xxx on this machine; never 8080)
npm run typecheck        # tsc --noEmit, strict
npm test                 # vitest + testing-library (jsdom)
npm run build            # tsc --noEmit && vite build -> dist/
npm run contrast         # WCAG AA check of every token pair and sky stop (fails the run if any fail)
npm run tokens           # contrast check + regenerate src/styles/tokens.css and tokens.generated.ts
node scripts/spike-perf.mjs http://127.0.0.1:18462   # needs a running `vite preview`, system Chrome
```
Demo sign-in: any email and password. Reset all mock data: `localStorage.clear()` in the console. Review helper in the URL: `?sky=morning|day|evening|night`. Nimbus Home shows the arrival when you were away more than 4 hours or something needs you; reset with `localStorage.clear()`.

## Folder map
```
src/
  api/            client.ts (ApiClient interface = /api/v1 shapes), types.ts, chat-types.ts, hooks.ts (TanStack Query),
                  provider.tsx (THE swap point), mock/ (client, seed, fake assistant)
  components/
    ui/           shadcn components (Radix). Add new primitives here.
    shell/        AppShell, Sidebar, BottomNav, CommandPalette, Nimbus (the cloud character), theme, PageHeader, EmptyState, ErrorBoundary...
    chat/         LIGHT: chat-store, store-context, panel-context, actions. HEAVY (lazy, loaded on first interaction): runtime (assistant-ui), Thread, AssistantPanel (slim Ask Nimbus), HomeConversation, blocks/
    SkyBackground.tsx
  features/       home (Nimbus Home: arrival, conversation, Activity/Memory), agents, inbox, contacts, integrations, auth, design  (one owner each)
  lib/            utils, format (Indian numbers, IST), storage (safe localStorage), welcome (pure: greeting, briefing, hybrid opening rule), activity (pure), sky, hotkeys, media
  styles/         index.css (Tailwind + keyframes), tokens.css + tokens.generated.ts (GENERATED)
  routes.tsx      every route; feature screens are lazy
scripts/          tokens.mjs, sky-palette.mjs, contrast.mjs, spike-perf.mjs
```

## File-ownership rule (parallel work)
- Each engineer owns exactly one feature folder under `src/features/<name>/` and may create files freely inside it. **Do not edit another feature folder.**
- Shared code (`src/components`, `src/api`, `src/lib`, `src/styles`, `scripts`, `routes.tsx`) is changed only with the smallest possible edit; re-read the file right before editing and list the edit in your report. Prefer adding a new file over editing a shared one.
- Feature code imports only from `@/components`, `@/api`, `@/lib`, never from another feature, and never from `@/api/mock` (only `provider.tsx` does).

## How to add a screen
1. Create `src/features/<name>/<Name>Page.tsx` with `export default function`. Wrap content in `<Page>` and start with `<PageHeader title description actions />` (text sits directly on the sky, so use only `text-foreground` or `text-sky-text` there; put everything else on `Card`).
2. Register it lazily in `src/routes.tsx` under the `AppShell` children. Add a nav item in `components/shell/nav.ts` only if it is a top-level destination (rail, bottom bar, drawer and command palette all follow `NAV`).
3. Every screen needs: skeleton while loading, an empty state (`EmptyState`: what this is, one action, one example; voice in `COPY-VOICE.md`), an error state with Try again, and a phone layout checked at 390 px.
4. Data comes from hooks in `src/api/hooks.ts` (keys start with the workspace id). Mutations call `useInvalidate`-style helpers there.

## How to add a mock endpoint
1. Add the method to the `ApiClient` interface in `src/api/client.ts`, with the planned `/api/v1` route in a doc comment, and types in `types.ts`.
2. Implement it in `src/api/mock/client.ts` (data lives in `seed.ts`; mutate the in-memory `db` and call `save()` to persist to localStorage; use `wait()` for latency).
3. Add a hook in `hooks.ts`, and a test in `src/api/mock/client.test.ts`. To go real later, implement the same interface with `fetch`/SSE and pass it to `<ApiProvider client={...}>`; nothing else changes.

## How to add a chat block renderer
1. Data type in `src/api/chat-types.ts` (`BlockType`, `BlockByType`; streamed as a `data-<type>` part, versioned with `v: 1`).
2. Plain-text fallback case in `components/chat/blocks/fallback.ts` (used on crash, for copy and for sending the same answer by WhatsApp or email).
3. Component in `components/chat/blocks/`; blocks never touch the store, they call `useChatActions()` (`sendText`, `respondApproval`, `submitForm`, `action`).
4. Register in `blockRegistry` in `blocks/index.tsx`; the thread, `/design` and tests pick it up. Emit it from `api/mock/assistant.ts` for demos. Tests: add a sample to `blocks.test.tsx`.
Approvals that must pause the model use a tool call named `request_approval` with an `approval` id (assistant-ui `respondToApproval`), not a data part.

## Theme token rules
Use token classes only (`bg-card`, `text-muted-foreground`, `border-border`, `bg-sky`), never hex in components. Change colours only in `scripts/tokens.mjs` (+ contrast pairs) then `npm run tokens`. Full rules and the AA table: `docs/design/THEME-BLUE.md`. Radius `rounded-md/lg` (10px). Status is never colour alone. Sky and welcome palettes live in `scripts/sky-palette.mjs` and are mirrored in `src/lib/sky.ts` (a test keeps them equal).

## Naming and conventions
- Files: components `PascalCase.tsx`, hooks and libs `kebab-case.ts`, tests next to code as `*.test.ts(x)`. Feature route components are `<Name>Page.tsx`.
- English only in UI copy, placeholders, chips and sample data. No exclamation marks, no "successfully". Money as `formatInr`, times in IST via `lib/format`.
- Strict TypeScript, no `any` without a comment. Wrap `localStorage` through `lib/storage` (try/catch). No `dangerouslySetInnerHTML`.
- Touch targets 44 px on phones (the `Button` sizes handle it), visible focus ring, `aria-label` on icon buttons, one `aria-live` region for streaming.
- Safety/compliance screens (DND, calling hours, consent) are intentionally NOT built; the only controls are the asks-first / acts-alone autonomy setting and the test-mode banner.

## Keyboard
Ctrl/Cmd+K palette, Ctrl/Cmd+J Ask Nimbus (focuses the input on Home, opens the slim panel elsewhere), `/` palette, `g h|a|i|c|p|s` go to a screen, `?` shortcut list, Enter send, Shift+Enter newline, Esc stop or close.

## Real backend (unit 3.3B)
Default is the in-browser mock. To talk to the `/api/v1` backend set `VITE_API_MODE=real` (optional `VITE_API_BASE`, default same-origin `/api/v1`). `npm run dev` proxies `/api/v1` to `http://127.0.0.1:18080` (start the backend there, never on 8080):
```
VITE_API_MODE=real npm run dev -- --port 18462
```
Code: `src/api/http/` (`client.ts` = ApiClient, `transport.ts` = fetch + cookie session + `X-CSRF-Token`, `errors.ts` = `ApiError` / `NotAvailableError` with plain-English messages). Tests use a fake `fetch`; no backend needed.

The app lives under `/app/`: Vite `base: '/app/'` and the router `basename` (from `import.meta.env.BASE_URL`), so `npm run dev` serves http://localhost:PORT/app/. Backend emails link to `/app/verify-email?token=`, `/app/reset-password?token=`, `/app/forgot-password` and `/app/accept-invite?token=`; these are the routes `/verify-email`, `/reset-password`, `/forgot-password`, `/accept-invite` under the basename. The backend serves `web/dist` (copied to `dist/web` by the root `npm run build`, which builds with `VITE_API_MODE=real`) at `/app/`; the CSP there forbids inline scripts, so never add one to `index.html` (theme init is `public/theme-init.js`).

Sign-up answers "check your email" (no session). A person who signs in with no workspace is sent to `/first-run` (one field: business name, prefilled from the `sessionStorage` copy of the sign-up name when it is still there); that screen creates the first workspace. `RequireAuth` redirects there from any app page.

Accept invite (real mode): `/accept-invite?token=` shows sign in / create account links carrying `?next=` (and a one-hour `localStorage` copy so the verify-email round trip can come back); signed in, "Accept invite" calls `session.joinWithInvite` (`POST /auth/accept-invite`, switch to the invited workspace, reload `/auth/me`) and goes Home. A different verified email is explained (`email_mismatch`). The mock keeps its own invite form.

People import: `contacts.import` posts `{ csv, consent, dnd? }` to `people/import`; the Import drawer (`features/people/ImportDrawer.tsx`, `lib/csv.ts` for the preview) is opened from the page action and the empty state. WhatsApp QR: the server sends `qrSvg`, shown as `<img src="data:image/svg+xml...">` (no QR library in the web bundle).

The http client keeps one `/auth/me` in flight and fails fast after a 401 until `session.current()` or a sign-in asks again (sign-out used to fire about eight).

### Nimbus in real mode (unit 4.4B)
`http/assistant.ts`: SSE reader, stream-chunk mapping (`toChunk`), stored thread (`mapThread`), pending approvals (`mapPending`) and `decideApproval`. `chat.stream` posts `{ message }` to `assistant/stream`; failures (not configured, rate limit, read-only role) become an in-thread notice. Approve/Decline on the inline card call `POST assistant/approvals/:id/decision` (no model turn): the card shows Working, then the outcome; a refusal stays on the card in plain words (404/409/410/422 close it, others can be retried) and what the action produced is added as an assistant message. Create-agent cards reuse `plan_card` (timing, details, missing), `setup_form`, `test_run_preview` (per person, held messages) and a `notice` with a link for the saved draft. Mock mode is unchanged (`ChatStore.respondApproval` branches on `api.mode`).

### Gaps in real mode (no backend endpoint yet)
| Method | Behaviour |
|---|---|
| `chat.parseCsv` | local parse via a non-persistent mock (no backend route) |
| `chat.threads.*` | one server thread (`GET assistant/thread`); `upsert`/`rename`/`remove` are no-ops (no New chat, no thread list) |
| Chat card taps (Looks right, Start, setup answers) | sent as plain user messages through the stream (no separate action route); the tap itself is not stored as a bubble |
| Approvals "Not now" | hides the card locally only; it stays pending on the server (shows again on reload). No Approvals page, by design |
| `approvals.list(status)` | only `pending` (and `all`) are served; other statuses are `[]` |
| `session.invite`, `session.acceptInvite` | throw `NotAvailableError` (no invite preview; the real flow uses `session.joinWithInvite`) |
| `settings.update` | throws `NotAvailableError`; `settings.get` is composed from `/channels` + `/pause` (no integrations, playbook or billing) |
| Email SMTP | rejected with `smtp_not_supported` (Resend only) |
| Workspace `city`/`plan` | show role and status; `testMode` comes from the active workspace's settings |

### Chat behaviour (unit 6.5)
A message sent while Nimbus is working is queued (`UIMessage.queued`, shown as "Queued") and sent when the turn ends; Stop is explicit and keeps the partial text ("Stopped by you."). `Thread.tsx` shows "Nimbus is working... Ns" with the running tool, and folds data cards of older assistant messages (`blocks/fallback.ts` `isCollapsible`/`blockSummary`). Card buttons use `CardActionButton`: `href` only passes `lib/safe-href.ts` (known /app/ paths). Unknown blocks render their plain text in a neutral card. `/app/integrations?open=whatsapp|email|voice` opens that drawer.
