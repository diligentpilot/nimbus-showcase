# COMPONENTS: inventory, states, accessibility, shadcn mapping

Status: PROPOSAL (design only). Date 2026-11-25. Tokens come from `THEME.md`. Chat primitives come from the pick in `docs/research/chat-harness-oss.md`: `assistant-ui` (Thread, Composer, BranchPicker, ThreadList, `makeAssistantToolUI`) styled with our tokens, AI SDK UI message stream. "Drawn" = visible in `docs/design/mockups/`.

Global a11y rules: every control reachable by keyboard with a visible 2px `--ring` focus; touch targets 44px on mobile, 32px desktop minimum 24px; status is never colour-only (icon or word); streaming message is the only `aria-live="polite"` region; all motion respects `prefers-reduced-motion`; Hindi content has `lang="hi"`, Hinglish `lang="hi-Latn"`; dialogs trap focus and restore it; Esc closes overlays.

| # | Component | shadcn/ui or library base | Drawn |
|---|---|---|---|
| 1 | Left rail | `Sidebar` (collapsible, `SidebarMenu`) | all |
| 2 | Workspace switcher | `DropdownMenu` + `Avatar` (or `Command` popover) | rail |
| 3 | Chat composer | assistant-ui `Composer` + `Textarea`, `Button`, `DropdownMenu` (mode) | home, mobile |
| 4 | Message | assistant-ui `Thread` message parts + `streamdown`; `Avatar` | home |
| 5 | Tool-call row | `Collapsible`; custom | home |
| 6 | Approval card | `Card` + `Button` + `Alert`; `makeAssistantToolUI('request_approval')` | home, inbox, mobile |
| 7 | Lead table | `Table` + `Checkbox` + `Badge`; TanStack Table for sort and select | home, contacts |
| 8 | Campaign plan | `Card`, `Tabs`, custom step list; `data-artifact` | panel |
| 9 | Call transcript | `Collapsible`, `Badge`; custom | inbox |
| 10 | Chart | `Chart` (shadcn, Recharts) with table fallback | panel |
| 11 | Setup checklist | `Card`, `Progress`, custom rows | rail, onboarding |
| 12 | Workflow node | custom on React Flow (`@xyflow/react`, MIT); `Sheet` inspector | workflows |
| 13 | Command palette | `Command` (cmdk) in `Dialog` | not drawn |
| 14 | Canvas panel | `ResizablePanel` desktop, `Sheet` / `Drawer` (vaul) mobile; `Tabs` | home, mobile |
| 15 | Empty states | custom over `Card`; illustration-free | spec only |
| 16 | Supporting | `Badge` (chips), `Switch`, `Select`, `Input`, `Tabs`, `Tooltip`, `Sonner` toast, `Skeleton`, `Dialog`, `Avatar` | all |

## 1. Left rail
Contents: workspace switcher, New chat + search button, primary nav (Home, Inbox, Contacts, Automations, Approvals, Settings) with count badges, named Campaigns, Recent chats, setup-progress card, profile, theme.
States: expanded 264px; collapsed 56px (icons plus tooltip); hover; current page (`aria-current="page"`, 3px accent bar); badge present; mobile off-canvas drawer with scrim; loading (skeleton rows).
A11y: `<nav aria-label>`; badge text is part of the accessible name ("Inbox, 3 unread"); drawer is a modal dialog on mobile (focus trap, Esc). On phones the rail is replaced by a bottom tab bar (Home, Inbox, Approvals, People, More), `aria-current` on the active tab.

## 2. Workspace switcher
Shows business name, city, plan; menu lists workspaces, "Create workspace", "Invite teammates", "Settings".
States: closed, open, single workspace (no chevron), switching (progress), error (cannot load). Switching a workspace reloads all data; show a skeleton, never stale data from the previous workspace.
A11y: button with `aria-haspopup="menu"` and name "Switch workspace, current: Sharma Cooling Co."; arrow keys in menu.

## 3. Chat composer
Elements: autosizing textarea (1 to 8 lines), attach, mode menu (Ask first / Auto for low-risk / Plan only), voice input, send/stop, suggestion chips (empty and after replies), slash and @ menus, character-safe Hindi input, shortcut hints.
States: empty (placeholder and chips), typing, with attachments (chips with remove), streaming (send becomes Stop, Esc stops), disabled offline ("Reconnecting"), recording (mic pulses, timer, cancel), error (message kept, Retry).
A11y: visible label (sr-only), `aria-keyshortcuts`, Stop has name "Stop generating"; Enter sends, Shift+Enter newline, Up edits last message; IME-safe (do not send during composition, important for IME keyboards).

## 4. Message
User bubble right, assistant content left with spark avatar; assistant message is a stack of parts (text, tool rows, blocks). Actions: copy, regenerate, good/bad, edit (user), branch switcher.
States: streaming (cursor-less, tool rows fade in), complete, stopped (labelled "Stopped"), error (inline Retry), edited (shows branch picker 1/2), long (collapse with "Show more" past ~40 lines only for tool output, never for the answer).
A11y: role `article` per message with author in the label; markdown tables and code get real semantics; only the streaming message is live.

## 5. Tool-call row
One line per step: status icon (running spinner, done check, failed cross), human sentence ("Searched contacts, 38 found"), read/write tag, duration. Expands to inputs and outputs (developer detail).
States: running, done, failed (red text plus icon, Retry), waiting for approval (amber), collapsed group ("3 steps"), expanded.
A11y: disclosure button with `aria-expanded`; running state announced once ("Searching contacts") not repeatedly.

## 6. Approval card
Anatomy: title ("Send WhatsApp to 21 people?"), risk/status chip, exact content preview (WhatsApp-styled), recipients count with link to list, check rows (opt-in, DND, quiet hours, cost, test mode), actions Approve and send / Edit / Skip / "Preview 3 messages", optional "always allow this kind" (off by default).
States: pending, edited, approved-in-test-mode ("Recorded, not sent"), approved-live ("Queued for 10:00"), held back (policy reason in plain words), rejected, expired, error. Approve shows an Undo for a short window where the send is queued, never after real delivery.
A11y: `role="group"` labelled by title; primary button focused when card appears only if the user asked for it (do not steal focus while typing); result announced via `aria-live`; destructive/irreversible actions need a confirm dialog. Server must re-check policy on approval (never trust the client) per `chat-harness-oss.md`.

## 7. Lead table
Columns: select, name and company, area, interest, score (number plus bar), channel, last touch, consent chip. Sticky header, row hover, row select with bulk bar ("2 selected: Add to campaign, Ask assistant about these, Tag").
States: loading (skeleton rows), empty, filtered, selected rows, truncated ("Showing 6 of 21, Open in panel"), error. Mobile: rows become cards (name, one line, score chip).
A11y: native `<table>`; checkboxes with names; sort state in `aria-sort`; the score is text first, bar decorative; horizontal scroll container is focusable.

## 8. Campaign plan
Summary stats (people, steps, cost), ordered steps with timing and conditions, safety summary, Approve plan / Test run on my number / Edit.
States: draft v-n, approved, running (live "46 of 100 sent", Pause), paused, finished (results strip), failed step.
A11y: ordered list; step state in text; version history in a menu.

## 9. Call transcript
Header: direction, time, duration, outcome chip; expandable speaker-labelled turns, assistant-written summary, "no audio stored" note, Book meeting action.
States: collapsed, expanded, no answer, voicemail, failed, transcript unavailable.
A11y: disclosure pattern; speaker names are text; non-English text a contact wrote carries a `lang` attribute.

## 10. Chart
Small, one message each: bars or line with direct labels, one accent colour plus neutrals, optional second series from `--chart-2`.
States: loading skeleton, empty ("No data yet"), error, with table fallback.
A11y: `role="img"` with a text summary, "View as table" toggle, no information by hue alone (patterns or direct labels), colours from tokens checked for 3:1 vs background.

## 11. Setup checklist
Rail summary card and inline card in chat/onboarding: 5 steps (workspace, WhatsApp, offer/playbook, customers, safety), progress bar, each row Connect/Edit with inline expansion.
States: not started, in progress, done, blocked (reason), all done (card replaced by usage summary).
A11y: list with progress as `role="progressbar"` and text "3 of 5".

## 12. Workflow node
Types: Trigger, AI step, Condition (two outputs yes/no), Send (can require approval), Wait, Call, Action, Handover. Shows icon, type label, title, one-line summary, status.
States: default, hover, selected (ring), approval-required (dashed border), running, succeeded, failed, disabled. Edges: solid, dashed for fallback, green for the yes path. Canvas controls: zoom, fit, and an alternate Steps list for keyboard and screen-reader users (parity required).
A11y: canvas is a convenience view; the Steps tab is the accessible equivalent; nodes are buttons with full names ("WhatsApp intro, send message, needs approval").

## 13. Command palette
Opens on Ctrl/Cmd K or search button. Groups: Jump to (contacts, chats, automations), Actions (New chat, Pause outreach, Go live, Add a pack, Switch workspace, Toggle theme), Ask the assistant (always last).
States: empty (recent), typing (fuzzy results), no results (falls back to Ask), loading remote results.
A11y: combobox/listbox pattern (cmdk); announces result count; Esc closes; focus returns to trigger.

## 14. Canvas panel
Right panel 420px (resizable 360 to 640) with title, version tag, status chip, tabs (Plan, Message, Audience), actions, close. Fed by `data-artifact` parts; opens on "Open in panel" or when the assistant produces an artifact.
States: closed, open, loading (skeleton), editing (unsaved dot), conflict with a newer version, read-only (viewer role). Mobile: bottom sheet, 90 percent height, swipe or Close to dismiss. Under 1180px it overlays instead of squeezing the chat.
A11y: `complementary` region with a label; tabs follow the WAI-ARIA tabs pattern; opening does not steal focus unless the user pressed the open button.

## 15. Empty states
Rules: say what this is, give one action, one example, no illustrations in v1.
- New chat: greeting, "What should we fix first?", 3 suggestion chips from the pack, tip about voice input.
- Inbox empty: "Nothing needs you right now. Next message goes out at 10:00 am."
- Contacts empty: Import CSV, Add one person, "Ask the assistant to find leads".
- Automations empty: "Describe what should happen when a new lead arrives" plus 3 templates.
- Approvals empty: "Nothing waiting for your OK."
- Search no results: offer "Ask the assistant instead".
- Offline: "No connection. Your message is saved and will send when you are back."
- Error: plain cause, one retry button, no stack traces.

## 16. Other supporting components
- **Status chip** (`Badge`): neutral, ok, warn, bad, accent, outline; always icon dot plus word.
- **Test-mode banner**: persistent, `role="status"`, link "Go live checklist"; cannot be dismissed while any channel is in test mode.
- **Consent chip**: "WhatsApp opt-in: replied first", "Not on DND list", "Email only".
- **Inbox row and thread**: list row (avatar, name, preview, status chip, channel glyph), WhatsApp-style bubbles with ticks and the 24-hour window indicator, take over / hand back switch.
- **Connect card**: QR for WhatsApp, key box that goes to the vault (never echoed in chat).
- **Toasts** (`Sonner`): outcome statements only ("Recorded in test mode"), never "successfully".

## Not specified yet
Approvals queue page, notification centre, billing/credits UI, audit log table, branch comparison view, keyboard-shortcut sheet, permission-denied (viewer role) variants of each card. These need a second design pass after the direction is approved.
