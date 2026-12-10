# Design notes v2: the Home is the agent

Files: index, home-welcome, home-conversation, agent-view, agents-and-people, mobile (static HTML, inline CSS/JS, no network). Open via any static server. "Review" (top right) switches Direction A/B and sky (morning, day, evening, night). Follows docs/product/HOME-AGENT-CONCEPT.md (agent name Nimbus, 4 rail destinations, one card at a time, 3 chips, Asks first default). One deviation: no microphone icon in the input (owner said no audio).

## Directions
- A Cloud: soft and pastel, pill buttons, 24px radius, rounded system type (ui-rounded), sky-blue primary button, many clouds.
- B Daylight: whiter and crisper, 14px radius, light type (300 greeting), charcoal primary button, fewer clouds, white veil on the sky.
Recommended: A.

## Tokens (day)
| token | A Cloud | B Daylight |
|---|---|---|
| ink (text) | #2A2E35 | #2A2E35 |
| ink2 (muted) | #4B5563 | #4B5563 |
| surface | white 90% + blur | white 94% |
| primary / on-primary | #2A78AD / #FFFFFF | #262A31 / #FFFFFF |
| accent (links, focus) | #2A78AD | #1F6FA5 |
| accent-soft | #DCEEF9 | #DCEEF9 |
| warm (attention) | #FFD9B8, pip #FFB27A | same |
| butter (live bump) | #FFE9A8 | same |
| ok / ok-soft | #25684A / #DDF1E7 | same |
| sky top/mid/bottom | #B5DEF7 / #D3ECFB / #EEF8FE | same + white 42% veil |
| morning sky | #C6E1F6 / #F7E3D6 / #FFF3E3 | same + veil |
| evening sky | #B9CDEB / #F1D5CC / #FFE8C8 | same + veil |
| night sky (dark mode) | #3A455B / #48546E / #566280, ink #F4F7FB, ink2 #E2E8F2, surface #3A445A 74% | primary #F1F4F9 on #20262F |
No navy anywhere; night is soft slate.

## Type, radius, motion
Base 17px (16 on phone), greeting clamp 36-60px, agent lines 20px, card titles 22px, min tap 44px. Radius 24/16 (A), 14/10 (B). Motion: words of the greeting rise in sequence, clouds drift 170-380s, character bobs and blinks, eyes follow the pointer, rings pulse while it speaks, moods idle/think/happy/sleep, cards rise 0.5s. All of it is disabled under prefers-reduced-motion.

## Verified contrast (WCAG ratio, computed)
ink on sky 9.6-11.1; muted on sky 5.3-6.2 (day), 4.7 (evening top), 6.1 (morning); night ink on sky 5.7+, night muted about 5; A button 4.8; B button 14.4; link B 5.4; muted on card 7.6; warm banner 8.2.

## Components to build
Sky (gradient, orb, cloud layer, time-of-day), Nimbus character (4 moods, speaking ring, gaze), icon rail (4 items, tooltip, dot, phone menu), workspace pill and switcher, greeting with word reveal, composer, suggestion chips, agent message (streamed), user bubble, Approval card (Approve / Edit in place / Skip, "1 of N"), done pill, Plan card, Setup question card (options or one button), Test run card, Agent status card, read-only flow map with live counts and loop note, Asks first / Acts alone segmented control, waiting banner, list rows (agent, person), tabs and filters, toast.

## Removed versus build 1
Stats grid, activity feed, side "Ask assistant" panel, labelled navy sidebar, tab strip, Inbox/Approvals as destinations, chat history list, all navy, compliance/safety screens.

## Open
Workspace switcher is a pill at top left (could move into Settings). Settings screen not designed this round.


# Round 2: work pages in a real app shell (Direction A)
Files: agents.html, agent-detail.html (?a=0-5, ?t=o|a|s|g), people.html (?open=Name, ?state=loading|empty|error), inbox.html, approvals.html, settings.html (?s2=Section). Old agent-view.html and agents-and-people.html are superseded. Sample business: Sharma Cooling, HVAC dealer, Delhi NCR (28 people rows, 6 agents, 8 approvals, 8 conversations). Home keeps the immersive sky and slim floating rail, its Agents, People and Settings icons now lead here.

## Shell
Left sidebar 236px, white: workspace switcher, nav with counts (Home, Agents, People, Inbox, Approvals with a peach count, Settings), Ask Nimbus at the bottom (opens a 380px slide-over that knows the current page: opening line, 2-3 suggested questions, input; Ctrl J). Top bar 56px: title, global search with Ctrl K hint (command palette: pages, agents, people), one primary action. Work surface is #F6FAFD with a soft sky wash and two small clouds fading out at the top only; empty states reuse the wash plus Nimbus. Dark mode (night sky in Review) is soft slate #1E232B, panels #262C36.
Phone (860px and below): sidebar becomes a bottom tab bar, search is in the palette, tables become cards with labelled rows, three-pane inbox becomes list then thread, drawers and the Nimbus panel go full width.

## Density rules
14px base, 12px for table headers and meta, 17px page title, 24px KPI numerals. Tabular numerals on every count, money, time. Hairline 1px borders, radius 12 for cards and 8 for controls, shadow only on floating layers. 34px controls, 36-42px table rows, 24px page gutters. Sticky table headers, rows are focusable (Enter opens, arrows move), 2px accent focus ring, autonomy is always a visible two-state control (Asks first / Acts alone).

## Patterns
Table: sticky header, status pill with dot, owner as plain text (You as a blue pill), right-aligned numbers, saved views as a segmented control, column chooser popover, selection triggers a floating bulk bar. Drawer: right 500px with dim overlay, header (avatar, name, status, close), sections: contact, owner with Take over / Hand back, conversation timeline with transcript expander, notes. Approvals: queue table plus sticky preview with Approve / Edit (in place) / Skip, bulk approve, J K A shortcuts. Flow map: read-only wide row, each count clickable, live counts bump. States: skeleton rows, empty (wash and Nimbus), inline error with retry.

## Contrast (computed)
Muted on work bg 7.2, on header wash 6.3, status pills 5.7-6.3, primary button 4.8, dark ink 13.1, dark muted 11.4.

## Real-build component list (additions)
AppShell, Sidebar, WorkspaceSwitcher, NavItem with count, BottomTabBar, TopBar, CommandPalette, NimbusPanel (context-aware), PageHeader, Tabs, SegmentedControl, FilterChip, SavedViews, DataTable (sticky head, selection, column chooser, card mode), StatusPill, ChannelBadge, HealthBar, KpiStrip, LineChart with tooltip, FlowMap, DetailsPanel, ActivityRow with Why, StepEditor, SettingsForm and FormRow, Toggle, ConnectionCard, MembersTable, ThreePaneInbox, ThreadBubble, Composer with take-over banner, ApprovalPreview, BulkBar, Drawer, Timeline, TranscriptExpander, Skeleton, EmptyState, ErrorState, Toast.


# Round 3: Home inside the app frame
Supersedes the immersive Home and the floating rail. agent-view.html and agents-and-people.html were removed. Nav item "Home" is now "Nimbus" (cloud icon, peach count = things needing you) on every page; on Nimbus the sidebar "Ask Nimbus" entry is hidden because the page is the agent.

## Layout rules
Same shell as other pages (236px sidebar, 56px top bar with title, search with Ctrl K, primary action "New chat" which restarts). The content area is the sky: gradient, soft sun/moon orb and drifting clouds, contained to the content area only. Sidebar and top bar stay clean white.
Arrive state: one centred column, content vertically centred. Nimbus 150px (120px phone), greeting clamp 26-38px, briefing 17px max 520px, composer max 640px, 3 chips centred. Nothing scrolls at 1440x900 or 390x844.
Chat state: compact header (Nimbus 44px, 36px phone, name plus one-line status) pinned at top on a translucent bar; thread centred at 740px max (padding 24px, 14px phone); composer docks at the bottom at 740px (dock 788px including padding); contextual chips sit above the composer; a 50% white veil over the sky keeps text calm (35% slate at night).

## Shrink transition (spec)
Trigger: send, chip tap, or auto-start. Set data-mode=chat on the Home container. Over 450-500ms with cubic-bezier(.2,.8,.2,1): Nimbus width 150 to 44, greeting and briefing max-height 240 to 0 with 250ms fade, status line fades in after 100ms, thread flex-grow 0 to 1 (this pushes the header up and the composer down), dock max-width 688 to 788, sky veil fades in over 600ms. No transforms on the thread, no zoom. All transitions and animations are disabled under prefers-reduced-motion. Reset is New chat (reload).

## Files
home-welcome.html (arrival, then the scripted story in place) and home-conversation.html (starts directly in chat state: approval, or ?start=create&q=). Story: approval (Approve / Edit / Skip), example sentence typed on Send, plan card, leads question, connect WhatsApp, test run, Start, open the agent (agent-detail.html). mobile.html frames both at 390px with the bottom tab bar.

# Round 4: one background, floating tiles, compact scale (applies to every page)
## Single background rule
One fixed full-viewport sky (day #B5DEF7 to #D3ECFB to #EEF8FE, plus morning, evening and slate night variants) sits behind everything. No header band, no top bar strip, no sidebar fill, no divider lines. Work pages: a 38% white veil and 3 faint clouds. Home: no veil and 6 clouds with a visible sun or moon orb. The app is capped at 1680px wide and centred; the sky always fills the viewport.

## Tiles
Everything is a tile: workspace switcher, nav, title, search (Ctrl K), primary action, KPI cells, tables, cards, drawers (inset 12px from the edge), Nimbus panel, composer, tabs, filters. Tile: white 94% (night: slate 92%), 1px hairline #E2E9F0, radius 16 (14 for pills and the composer, 12 for buttons, 10 for inner rows), shadow 0 1px 2px rgba(50,90,130,.06), 0 4px 14px rgba(50,90,130,.08). Gaps: 16px between shell columns and page edge, 12px between tiles, 14px under the top row. Hover: sky tint #DCEEF9 plus 1px accent hairline (nav items, rows, chips, filters), clickable cards lift 2px; table rows highlight as a rounded tile. Selected: sky tint plus solid accent border (nav, tabs, settings sections, list rows). Focus: 3px accent ring. Transitions 150ms, none under reduced motion.

## Compact type scale (fixed px, nothing scales with viewport width)
Body 14, tables 13 (headers 12), page title 15, KPI numerals 20, Home greeting 28, card title 15, chat text 14, chips 13, buttons 13. Card padding 14, thread width 660 (dock 692 incl. padding), arrival composer 432, controls 34 (top row 40). Nimbus: 104 on arrival, 34 in the compact chat header, 32 as the message avatar. No clamp(), no vw font sizes.

## Compact chat header
Pill tile with Nimbus 34 plus name and one-line status on one row, centred above the thread; arrival uses the same element with the greeting row expanded (no layout direction flip).

## Round 9: Approvals removed, Settings becomes Integrations (channels only)
- **Approvals is gone** (page, nav item, count, palette entry). Anything needing the owner's OK is raised by Nimbus inside the conversation, one at a time.
- **Nav is now:** Nimbus, Agents, People, Inbox, Integrations. The Settings page and its sections (Workspace, Team, Playbook, Billing) are removed for now; they return later.
- **Why "Integrations":** it is the term owners already know from other SaaS tools, and it stays correct when calendar, sheets or a CRM arrive. Inside it, WhatsApp, Email and Voice are the "channels". Page copy says: "Connect the channels Nimbus uses to reach your customers."
- **integrations.html** is a grid of three floating tiles (3 columns on a wide screen, 2 on a laptop, 1 on a phone): WhatsApp and Email are connected from the UI, Voice is "Managed by us" and read-only (the team sets it up from the backend).
  - WhatsApp drawer: "Scan QR" (default) or "Business API" (phone number ID, token as a secret field, webhook address with Copy). Disconnect at the bottom when connected.
  - Email drawer: service (Resend or EmailingAgents), API key as a secret field, sender name and address, optional reply-to, "Send test". Disconnect when connected.
  - Voice drawer: read-only facts and "Message our team".
- Secrets are never shown again after saving (matches the backend's encrypted settings).
