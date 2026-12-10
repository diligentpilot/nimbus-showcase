# THEME-BLUE: sky blue, a tinge of navy

Status: IMPLEMENTED in `web/` (2026-11-25). Replaces Neem / Mitti / Ink from `THEME.md` at the user's explicit request. Source of truth: `web/scripts/tokens.mjs` (hex values) and `web/scripts/sky-palette.mjs` (time-of-day skies). `npm run tokens` regenerates `src/styles/tokens.css` (shadcn-style CSS variables, `:root`/`.light` and `.dark`) and `src/styles/tokens.generated.ts` after running the contrast check. A unit test fails if the generated files drift.

## Principles
- **Navy** (`--sidebar`, headings, dark base) anchors the left rail and the phone bottom bar. **Sky blue** is the accent: `--sky` (#38BDF8) for glows, badges, active bars and the 'Sky' button (navy text on it); `--primary` (#08589A, a deeper sky) for buttons and links so white text and link text pass AA. **Very light blue tints** for page, hover, selected rows and chips. **White** surfaces for content cards.
- Font: Geist and Geist Mono, self-hosted from `@fontsource-variable/*` (no CDN). Radius 10px (`--radius: 0.625rem`). No purple, no gradients on controls; gradients exist only in the sky.
- Text placed **directly on the sky** may only use `text-foreground` or `text-sky-text` (`--sky-text`). Everything else sits on cards. Both are verified on every sky stop.

## Tokens (light and dark)
| Token | Light | Dark |
|---|---|---|
| `--background` | `#D7EBFB` | `#06111F` |
| `--foreground` | `#0A1F3C` | `#E6EFFA` |
| `--card` | `#FFFFFF` | `#0B1D33` |
| `--card-foreground` | `#0A1F3C` | `#E6EFFA` |
| `--popover` | `#FFFFFF` | `#0D2139` |
| `--popover-foreground` | `#0A1F3C` | `#E6EFFA` |
| `--primary` | `#08589A` | `#38BDF8` |
| `--primary-foreground` | `#FFFFFF` | `#04223F` |
| `--secondary` | `#E3F0FC` | `#12304F` |
| `--secondary-foreground` | `#0A3A66` | `#CFE6FA` |
| `--muted` | `#EAF3FC` | `#0F2540` |
| `--muted-foreground` | `#496079` | `#9CB4CE` |
| `--accent` | `#D8EBFB` | `#143A60` |
| `--accent-foreground` | `#07335C` | `#E6F3FF` |
| `--sky` | `#38BDF8` | `#38BDF8` |
| `--sky-foreground` | `#04223F` | `#04223F` |
| `--destructive` | `#C62828` | `#F87171` |
| `--destructive-foreground` | `#FFFFFF` | `#2A0707` |
| `--success` | `#0F7A4D` | `#4ADE9A` |
| `--success-soft` | `#DDF4E8` | `#0E3524` |
| `--success-soft-foreground` | `#0B5C3A` | `#8DF0BE` |
| `--warning` | `#9A5B00` | `#FBBF24` |
| `--warning-soft` | `#FFF0D2` | `#3B2A06` |
| `--warning-soft-foreground` | `#7A4700` | `#FCD679` |
| `--danger` | `#C62828` | `#F87171` |
| `--danger-soft` | `#FDE4E4` | `#3F1414` |
| `--danger-soft-foreground` | `#9B1C1C` | `#FCA5A5` |
| `--info` | `#08589A` | `#38BDF8` |
| `--info-soft` | `#DCEEFC` | `#0F3354` |
| `--info-soft-foreground` | `#07335C` | `#A5DCFB` |
| `--border` | `#D3E3F4` | `#1B3452` |
| `--input` | `#657F9D` | `#5F7C9C` |
| `--ring` | `#08589A` | `#7DD3FC` |
| `--sidebar` | `#0A2342` | `#040D19` |
| `--sidebar-foreground` | `#DCE9F8` | `#D3E3F5` |
| `--sidebar-muted-foreground` | `#9DB6D3` | `#8FA9C6` |
| `--sidebar-accent` | `#143862` | `#0F2A47` |
| `--sidebar-accent-foreground` | `#FFFFFF` | `#FFFFFF` |
| `--sidebar-border` | `#1C4373` | `#15304F` |
| `--sidebar-ring` | `#7DD3FC` | `#7DD3FC` |
| `--sky-text` | `#344D67` | `#9CB4CE` |
| `--chart-1` | `#08589A` | `#38BDF8` |
| `--chart-2` | `#1F8FD6` | `#7FA6CC` |
| `--chart-3` | `#0A2342` | `#E6EFFA` |
| `--chart-4` | `#6F93BA` | `#2B7BB9` |
| `--chart-5` | `#0F7A4D` | `#4ADE9A` |

## Sky background (`<SkyBackground />`, `src/components/SkyBackground.tsx`)
Soft baby-blue sky with white clouds in light mode; a deep-navy night sky with faint clouds and stars in dark mode. Pure inline SVG and CSS (about 5 KB, no network assets). Layered clouds at the edges and top, very slow drift (120 to 200 s, alternate), disabled under `prefers-reduced-motion` by a global rule. `<AppShell/>` renders it once, so every feature screen inherits it; login, signup and onboarding render it directly. Content uses `Card` (white) or `bg-card/80` surfaces.

The tint follows the time of day in IST (dawn 05-10, day 11-16, dusk 17-19, night 20-04), re-evaluated every minute. Force one with `?sky=dawn|day|dusk|night` (design review and screenshots). Gradient stops, top to bottom:

| Period | Light app sky | Dark app sky | Welcome overlay (top, bottom, text, secondary) |
|---|---|---|---|
| dawn | #F6DCD7, #DDE8F6, #D7EBFB | #0A1B33, #08172A, #06111F | #FBE3DC, #CFE4F7, #0A1F3C, #344D67 |
| day | #BFE0F8, #D7EBFB, #E4F1FC | #0A1B33, #06111F, #050E1A | #BFE0F8, #E4F1FC, #0A1F3C, #344D67 |
| dusk | #EBCFC4, #DCDDEF, #D3E3F5 | #0F1E36, #08172A, #06111F | #F4C9A9, #C9CFEE, #2A1633, #4B3552 |
| night | #BBD0EB, #C8DBF0, #D4E4F5 | #081529, #06111F, #050E1A | #071327, #0E2748, #F2F7FD, #B7CBE3 |

## Welcome moment (`<Welcome />`)
Shown once per visit (sessionStorage), on top of the shell after sign-in. Greeting by first name that changes with the period, a one-line summary built by the pure function `buildWelcome` (`src/lib/welcome.ts`, unit-tested), clouds drifting in and settling, and a small cloud character: relaxed (eyes closed, slow float) when nothing needs the owner, attentive (eyes open, soft pulse ring) when approvals wait. Click, Esc or the button skips it. It auto-dismisses after 8 s except under reduced motion, where the final state shows instantly and stays until dismissed. Replay with `?welcome=1`; add `&static=1` for the final state without animation.

## Contrast (WCAG 2.1 AA), computed not guessed
`npm run contrast` (`scripts/contrast.mjs`) computes the WCAG relative-luminance ratio for every pair below, light and dark, plus text on every sky gradient stop and the welcome palettes. **Result on 2026-11-25: 178 of 178 checks pass, 0 fail.** Thresholds: 4.5 for text, 3.0 for focus rings, input borders and chart marks. Adjustments made while iterating: input border darkened (#7A93AE to #657F9D), chart-2 and chart-4 darkened for 3:1 on white, primary darkened to #08589A and sky-text to #344D67 so they pass on the darkest light sky stops, night light sky lightened to #BBD0EB.

| Mode | Pair | Ratio | Min |
|---|---|---|---|
| light | foreground on background | 13.47 | 4.5 |
| light | sky-text on background | 7.14 | 4.5 |
| light | foreground on card | 16.48 | 4.5 |
| light | foreground on muted | 14.70 | 4.5 |
| light | card-foreground on card | 16.48 | 4.5 |
| light | popover-foreground on popover | 16.48 | 4.5 |
| light | primary-foreground on primary | 7.31 | 4.5 |
| light | primary on background | 5.98 | 4.5 |
| light | primary on card | 7.31 | 4.5 |
| light | primary on accent | 5.99 | 4.5 |
| light | secondary-foreground on secondary | 10.02 | 4.5 |
| light | accent-foreground on accent | 10.50 | 4.5 |
| light | muted-foreground on background | 5.31 | 4.5 |
| light | muted-foreground on card | 6.50 | 4.5 |
| light | muted-foreground on muted | 5.79 | 4.5 |
| light | muted-foreground on accent | 5.32 | 4.5 |
| light | muted-foreground on secondary | 5.61 | 4.5 |
| light | sky-foreground on sky | 7.51 | 4.5 |
| light | destructive-foreground on destructive | 5.62 | 4.5 |
| light | destructive on card | 5.62 | 4.5 |
| light | success on card | 5.37 | 4.5 |
| light | warning on card | 5.43 | 4.5 |
| light | danger on card | 5.62 | 4.5 |
| light | info on card | 7.31 | 4.5 |
| light | success-soft-foreground on success-soft | 6.98 | 4.5 |
| light | warning-soft-foreground on warning-soft | 6.83 | 4.5 |
| light | danger-soft-foreground on danger-soft | 6.75 | 4.5 |
| light | info-soft-foreground on info-soft | 10.80 | 4.5 |
| light | sidebar-foreground on sidebar | 12.80 | 4.5 |
| light | sidebar-muted-foreground on sidebar | 7.56 | 4.5 |
| light | sidebar-accent-foreground on sidebar-accent | 11.85 | 4.5 |
| light | sidebar-foreground on sidebar-accent | 9.63 | 4.5 |
| light | sidebar-muted-foreground on sidebar-accent | 5.68 | 4.5 |
| light | ring on background | 5.98 | 3 |
| light | ring on card | 7.31 | 3 |
| light | ring on muted | 6.52 | 3 |
| light | sidebar-ring on sidebar | 9.46 | 3 |
| light | sidebar-ring on sidebar-accent | 7.11 | 3 |
| light | input on card | 4.14 | 3 |
| light | input on background | 3.38 | 3 |
| light | chart-1 on card | 7.31 | 3 |
| light | chart-2 on card | 3.52 | 3 |
| light | chart-3 on card | 15.77 | 3 |
| light | chart-4 on card | 3.20 | 3 |
| light | chart-5 on card | 5.37 | 3 |
| dark | foreground on background | 16.33 | 4.5 |
| dark | sky-text on background | 8.88 | 4.5 |
| dark | foreground on card | 14.62 | 4.5 |
| dark | foreground on muted | 13.31 | 4.5 |
| dark | card-foreground on card | 14.62 | 4.5 |
| dark | popover-foreground on popover | 13.98 | 4.5 |
| dark | primary-foreground on primary | 7.51 | 4.5 |
| dark | primary on background | 8.85 | 4.5 |
| dark | primary on card | 7.92 | 4.5 |
| dark | primary on accent | 5.43 | 4.5 |
| dark | secondary-foreground on secondary | 10.47 | 4.5 |
| dark | accent-foreground on accent | 10.33 | 4.5 |
| dark | muted-foreground on background | 8.88 | 4.5 |
| dark | muted-foreground on card | 7.94 | 4.5 |
| dark | muted-foreground on muted | 7.24 | 4.5 |
| dark | muted-foreground on accent | 5.45 | 4.5 |
| dark | muted-foreground on secondary | 6.30 | 4.5 |
| dark | sky-foreground on sky | 7.51 | 4.5 |
| dark | destructive-foreground on destructive | 6.71 | 4.5 |
| dark | destructive on card | 6.13 | 4.5 |
| dark | success on card | 9.86 | 4.5 |
| dark | warning on card | 10.16 | 4.5 |
| dark | danger on card | 6.13 | 4.5 |
| dark | info on card | 7.92 | 4.5 |
| dark | success-soft-foreground on success-soft | 9.88 | 4.5 |
| dark | warning-soft-foreground on warning-soft | 9.89 | 4.5 |
| dark | danger-soft-foreground on danger-soft | 8.37 | 4.5 |
| dark | info-soft-foreground on info-soft | 8.77 | 4.5 |
| dark | sidebar-foreground on sidebar | 14.93 | 4.5 |
| dark | sidebar-muted-foreground on sidebar | 8.04 | 4.5 |
| dark | sidebar-accent-foreground on sidebar-accent | 14.56 | 4.5 |
| dark | sidebar-foreground on sidebar-accent | 11.14 | 4.5 |
| dark | sidebar-muted-foreground on sidebar-accent | 6.00 | 4.5 |
| dark | ring on background | 11.37 | 3 |
| dark | ring on card | 10.18 | 3 |
| dark | ring on muted | 9.27 | 3 |
| dark | sidebar-ring on sidebar | 11.70 | 3 |
| dark | sidebar-ring on sidebar-accent | 8.73 | 3 |
| dark | input on card | 3.92 | 3 |
| dark | input on background | 4.38 | 3 |
| dark | chart-1 on card | 7.92 | 3 |
| dark | chart-2 on card | 6.65 | 3 |
| dark | chart-3 on card | 14.62 | 3 |
| dark | chart-4 on card | 3.75 | 3 |
| dark | chart-5 on card | 9.86 | 3 |

The full list including the sky stops is in `web/scripts/contrast-report.json`.

## Rules for contributors
1. Never write a hex value in a component. Use token classes (`bg-card`, `text-muted-foreground`, `border-border`).
2. New colour? Add it to `scripts/tokens.mjs` for both modes **and** add its contrast pairs to the `pairs` list; `npm run tokens` must report all pass.
3. Status is never colour alone: pair the colour with a word or icon.
4. Focus ring is 2px `--ring` (`--sidebar-ring` on navy) with 2px offset, set globally.
5. Motion respects `prefers-reduced-motion` (global rule). 
