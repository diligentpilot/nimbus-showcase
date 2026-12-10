# THEME: design tokens and directions

Status: PROPOSAL, awaiting user approval. Date 2026-11-25. Nothing here is built. Live previews: `docs/design/mockups/index.html` (switch direction and light/dark).

All colours are hex and map one-to-one to shadcn/ui CSS variables (names unchanged: `--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--border`, `--input`, `--ring`, `--sidebar*`, `--chart-1..5`). We add `--success`, `--warning`, `--destructive-soft`, `--success-soft`, `--warning-soft`, and register them in Tailwind v4 via `@theme inline { --color-success: var(--success); ... }`. Dark mode is the `.dark` class. Every foreground colour in the tables below has been checked by script against WCAG 2.x (relative luminance formula); the ratio tables are computed, not estimated.

## Shared rules (all directions)

Spacing scale (all directions, 4px base): `0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 56, 80`. Tailwind default maps 1:1 (`1 = 4px`). Layout constants: rail 264px (collapsed 56px), canvas panel 420px, chat column max 760px, table row 40px (compact 32px), touch target 44px on mobile.

- **Typography scale**: 12 / 13 / 14 (body, default) / 15 / 18 / 22 / 28 px. Line height 1.5 body, 1.25 headings. Chat body is 14.5px at 1.6 for reading comfort. Numbers use `font-variant-numeric: tabular-nums` in tables.
- **Devanagari**: Latin and Devanagari are never mixed in one font file on purpose. The font stack always ends `..., "Noto Sans Devanagari", system-ui, sans-serif`, so Hindi text falls back to Noto per glyph. Devanagari needs about 8 percent more line height; set `lang="hi"` on Hindi content so the browser picks the right shaping. Hinglish (Latin script) uses the normal Latin font. On low-end Android, rely on system Noto Sans Devanagari; do not ship the webfont unless the device lacks it (`unicode-range` subset, `font-display: swap`).
- **Elevation** (4 levels, shadow only where it signals layering): 0 flat page; 1 card (`0 1px 2px rgb(0 0 0 / .06)`); 2 popover, composer, approval card (`0 4px 16px -4px rgb(0 0 0 / .14)`); 3 modal, command palette, mobile sheet (`0 16px 48px -12px rgb(0 0 0 / .28)`). In dark mode shadows are replaced by a 1px white-5% ring plus a deeper shadow.
- **Motion**: 120ms for hover/press, 200ms for panels and sheets, `cubic-bezier(.2,.7,.2,1)`. Streaming text has no per-character animation; tool rows fade in. Only transform and opacity animate. Everything respects `prefers-reduced-motion` (all transitions off). No looping animation except the 3-dot typing indicator.
- **Iconography**: Lucide (ISC licence, matches shadcn), 1.75px stroke, 16px default and 20px for emphasis. The mockups use hand-drawn Lucide-style paths; the build uses `lucide-react`. Channel glyphs for WhatsApp use a neutral message-circle, never the brand logo.
- **Focus**: 2px ring in `--ring`, 2px offset, always visible with keyboard.
- **Status never by colour alone**: chips carry a dot or an icon and a word.

## Direction A: Neem (Calm, trustworthy, quietly Indian)

Cool green-grey neutrals and a deep teal primary. Close to the colour already in `ui/styles.css` (`#0f6b63`), so it is an evolution, not a restart. Feels like a careful accountant: calm, precise. Teal is not WhatsApp green and not purple-AI.

- **Typography**: Geist (UI), Geist Mono (numbers, IDs). Devanagari: Noto Sans Devanagari at the same weights. Fallback: Inter, system-ui.
- **Radius**: 10px base (`--radius: 0.625rem`); inputs and buttons 8px; cards 10px; composer 18px; chips full.
- **Feel**: Dense but legible; thin borders, soft shadows.

Tokens (mockup swatch row: background, sidebar, primary, accent, foreground):

| Token | Light | Dark |
|---|---|---|
| `--background` | `#F7F8F7` | `#0E1413` |
| `--foreground` | `#14201D` | `#E8EEEC` |
| `--card` | `#FFFFFF` | `#151C1B` |
| `--popover` | `#FFFFFF` | `#1A2220` |
| `--primary` | `#0B6B5D` | `#34C3A6` |
| `--primary-foreground` | `#FFFFFF` | `#04211B` |
| `--secondary` | `#EDF0EF` | `#1D2624` |
| `--secondary-foreground` | `#14201D` | `#E8EEEC` |
| `--muted` | `#EDF0EF` | `#1D2624` |
| `--muted-foreground` | `#55625E` | `#9AA7A3` |
| `--accent` | `#DFF0EC` | `#12302B` |
| `--accent-foreground` | `#08493F` | `#8FE3CF` |
| `--destructive` | `#B3261E` | `#F2877F` |
| `--destructive-soft` | `#FCECEA` | `#3A1815` |
| `--border` | `#E1E5E3` | `#26312F` |
| `--input` | `#84908C` | `#5F6E6A` |
| `--ring` | `#0B6B5D` | `#34C3A6` |
| `--success` | `#1B6B3A` | `#6FD38F` |
| `--success-soft` | `#E4F3E9` | `#12301D` |
| `--warning` | `#7A4F00` | `#F0BF5E` |
| `--warning-soft` | `#FDF3DC` | `#35280A` |
| `--sidebar` | `#F0F2F1` | `#0A0F0E` |
| `--sidebar-foreground` | `#2A3733` | `#C9D4D1` |
| `--sidebar-accent` | `#E1E6E4` | `#18211F` |
| `--sidebar-border` | `#DDE2E0` | `#1E2927` |
| `--chart-1` | `#0B6B5D` | `#34C3A6` |
| `--chart-2` | `#B86E00` | `#E5A23A` |
| `--chart-3` | `#2F6FB5` | `#6FA8E8` |
| `--chart-4` | `#B8456B` | `#E27BA0` |
| `--chart-5` | `#6B7A76` | `#8FA09B` |

CSS (paste into `globals.css`):

```css
.theme-neem {
  --background: #F7F8F7;
  --foreground: #14201D;
  --card: #FFFFFF;
  --popover: #FFFFFF;
  --primary: #0B6B5D;
  --primary-foreground: #FFFFFF;
  --secondary: #EDF0EF;
  --secondary-foreground: #14201D;
  --muted: #EDF0EF;
  --muted-foreground: #55625E;
  --accent: #DFF0EC;
  --accent-foreground: #08493F;
  --destructive: #B3261E;
  --destructive-soft: #FCECEA;
  --border: #E1E5E3;
  --input: #84908C;
  --ring: #0B6B5D;
  --success: #1B6B3A;
  --success-soft: #E4F3E9;
  --warning: #7A4F00;
  --warning-soft: #FDF3DC;
  --sidebar: #F0F2F1;
  --sidebar-foreground: #2A3733;
  --sidebar-accent: #E1E6E4;
  --sidebar-border: #DDE2E0;
  --chart-1: #0B6B5D;
  --chart-2: #B86E00;
  --chart-3: #2F6FB5;
  --chart-4: #B8456B;
  --chart-5: #6B7A76;
}

.theme-neem.dark {
  --background: #0E1413;
  --foreground: #E8EEEC;
  --card: #151C1B;
  --popover: #1A2220;
  --primary: #34C3A6;
  --primary-foreground: #04211B;
  --secondary: #1D2624;
  --secondary-foreground: #E8EEEC;
  --muted: #1D2624;
  --muted-foreground: #9AA7A3;
  --accent: #12302B;
  --accent-foreground: #8FE3CF;
  --destructive: #F2877F;
  --destructive-soft: #3A1815;
  --border: #26312F;
  --input: #5F6E6A;
  --ring: #34C3A6;
  --success: #6FD38F;
  --success-soft: #12301D;
  --warning: #F0BF5E;
  --warning-soft: #35280A;
  --sidebar: #0A0F0E;
  --sidebar-foreground: #C9D4D1;
  --sidebar-accent: #18211F;
  --sidebar-border: #1E2927;
  --chart-1: #34C3A6;
  --chart-2: #E5A23A;
  --chart-3: #6FA8E8;
  --chart-4: #E27BA0;
  --chart-5: #8FA09B;
}
```

Contrast, Neem (WCAG AA: 4.5:1 text, 3:1 non-text):

| Mode | Pair | Foreground | Background | Ratio | Needs | Result |
|---|---|---|---|---|---|---|
| light | Body text on page | `#14201D` | `#F7F8F7` | 15.73:1 | 4.5:1 | pass |
| light | Body text on card | `#14201D` | `#FFFFFF` | 16.75:1 | 4.5:1 | pass |
| light | Secondary text on page | `#55625E` | `#F7F8F7` | 5.99:1 | 4.5:1 | pass |
| light | Secondary text on card | `#55625E` | `#FFFFFF` | 6.37:1 | 4.5:1 | pass |
| light | Secondary text on muted fill | `#55625E` | `#EDF0EF` | 5.56:1 | 4.5:1 | pass |
| light | Primary button label | `#FFFFFF` | `#0B6B5D` | 6.41:1 | 4.5:1 | pass |
| light | Primary as link/text on page | `#0B6B5D` | `#F7F8F7` | 6.02:1 | 4.5:1 | pass |
| light | Text on accent (selected row, chip) | `#08493F` | `#DFF0EC` | 8.75:1 | 4.5:1 | pass |
| light | Rail item text | `#2A3733` | `#F0F2F1` | 11.03:1 | 4.5:1 | pass |
| light | Destructive text on page | `#B3261E` | `#F7F8F7` | 6.14:1 | 4.5:1 | pass |
| light | Destructive text on its soft fill | `#B3261E` | `#FCECEA` | 5.70:1 | 4.5:1 | pass |
| light | Success text on its soft fill | `#1B6B3A` | `#E4F3E9` | 5.70:1 | 4.5:1 | pass |
| light | Warning text on its soft fill | `#7A4F00` | `#FDF3DC` | 6.46:1 | 4.5:1 | pass |
| light | Input/checkbox border vs page (non-text) | `#84908C` | `#F7F8F7` | 3.11:1 | 3.0:1 | pass |
| light | Focus ring vs page (non-text) | `#0B6B5D` | `#F7F8F7` | 6.02:1 | 3.0:1 | pass |
| light | Hairline divider vs page (decorative, no minimum) | `#E1E5E3` | `#F7F8F7` | 1.19:1 | none | n/a |
| dark | Body text on page | `#E8EEEC` | `#0E1413` | 15.84:1 | 4.5:1 | pass |
| dark | Body text on card | `#E8EEEC` | `#151C1B` | 14.72:1 | 4.5:1 | pass |
| dark | Secondary text on page | `#9AA7A3` | `#0E1413` | 7.47:1 | 4.5:1 | pass |
| dark | Secondary text on card | `#9AA7A3` | `#151C1B` | 6.95:1 | 4.5:1 | pass |
| dark | Secondary text on muted fill | `#9AA7A3` | `#1D2624` | 6.22:1 | 4.5:1 | pass |
| dark | Primary button label | `#04211B` | `#34C3A6` | 7.67:1 | 4.5:1 | pass |
| dark | Primary as link/text on page | `#34C3A6` | `#0E1413` | 8.42:1 | 4.5:1 | pass |
| dark | Text on accent (selected row, chip) | `#8FE3CF` | `#12302B` | 9.48:1 | 4.5:1 | pass |
| dark | Rail item text | `#C9D4D1` | `#0A0F0E` | 12.71:1 | 4.5:1 | pass |
| dark | Destructive text on page | `#F2877F` | `#0E1413` | 7.58:1 | 4.5:1 | pass |
| dark | Destructive text on its soft fill | `#F2877F` | `#3A1815` | 6.47:1 | 4.5:1 | pass |
| dark | Success text on its soft fill | `#6FD38F` | `#12301D` | 7.77:1 | 4.5:1 | pass |
| dark | Warning text on its soft fill | `#F0BF5E` | `#35280A` | 8.44:1 | 4.5:1 | pass |
| dark | Input/checkbox border vs page (non-text) | `#5F6E6A` | `#0E1413` | 3.48:1 | 3.0:1 | pass |
| dark | Focus ring vs page (non-text) | `#34C3A6` | `#0E1413` | 8.42:1 | 3.0:1 | pass |
| dark | Hairline divider vs page (decorative, no minimum) | `#26312F` | `#0E1413` | 1.39:1 | none | n/a |

## Direction B: Mitti (Warm, human, editorial)

Warm paper neutrals with a terracotta primary and serif display headings. Closest to Claude and Pancake in mood. Friendliest for first-time owners, a little less "tool-like". Risk: looks like a Claude clone; serif headings need a Devanagari serif partner.

- **Typography**: Display: Newsreader (headings only). UI: Inter. Devanagari: Noto Sans Devanagari for UI, Noto Serif Devanagari for headings. Mono: Geist Mono.
- **Radius**: 14px base; buttons 12px; cards 14px; composer 22px.
- **Feel**: Roomy, soft, paper-like. Slightly lower density.

Tokens (mockup swatch row: background, sidebar, primary, accent, foreground):

| Token | Light | Dark |
|---|---|---|
| `--background` | `#FAF7F2` | `#161210` |
| `--foreground` | `#231E1A` | `#F0E9E0` |
| `--card` | `#FFFDFA` | `#1E1916` |
| `--popover` | `#FFFDFA` | `#241E1A` |
| `--primary` | `#A93F22` | `#E7845F` |
| `--primary-foreground` | `#FFFFFF` | `#1D0C05` |
| `--secondary` | `#F1EBE2` | `#2A231E` |
| `--secondary-foreground` | `#231E1A` | `#F0E9E0` |
| `--muted` | `#F1EBE2` | `#2A231E` |
| `--muted-foreground` | `#665B51` | `#AA9E92` |
| `--accent` | `#F6E3D9` | `#3A2118` |
| `--accent-foreground` | `#7A2A12` | `#F4B49B` |
| `--destructive` | `#B3261E` | `#F2877F` |
| `--destructive-soft` | `#FCECEA` | `#3A1815` |
| `--border` | `#E7DFD3` | `#352D26` |
| `--input` | `#8E8173` | `#74675A` |
| `--ring` | `#A93F22` | `#E7845F` |
| `--success` | `#1F6B3A` | `#7BD08E` |
| `--success-soft` | `#E6F2E8` | `#142B1B` |
| `--warning` | `#7A4F00` | `#EDBE63` |
| `--warning-soft` | `#FBF0D6` | `#33260B` |
| `--sidebar` | `#F3EEE6` | `#110E0C` |
| `--sidebar-foreground` | `#3A322B` | `#D3C9BD` |
| `--sidebar-accent` | `#E8E0D4` | `#221C18` |
| `--sidebar-border` | `#E2D9CB` | `#29221D` |
| `--chart-1` | `#A93F22` | `#E7845F` |
| `--chart-2` | `#B07A10` | `#E3B24A` |
| `--chart-3` | `#3B6EA5` | `#7BAEE0` |
| `--chart-4` | `#5B7F3A` | `#9CC472` |
| `--chart-5` | `#7B6C5E` | `#A8998A` |

CSS (paste into `globals.css`):

```css
.theme-mitti {
  --background: #FAF7F2;
  --foreground: #231E1A;
  --card: #FFFDFA;
  --popover: #FFFDFA;
  --primary: #A93F22;
  --primary-foreground: #FFFFFF;
  --secondary: #F1EBE2;
  --secondary-foreground: #231E1A;
  --muted: #F1EBE2;
  --muted-foreground: #665B51;
  --accent: #F6E3D9;
  --accent-foreground: #7A2A12;
  --destructive: #B3261E;
  --destructive-soft: #FCECEA;
  --border: #E7DFD3;
  --input: #8E8173;
  --ring: #A93F22;
  --success: #1F6B3A;
  --success-soft: #E6F2E8;
  --warning: #7A4F00;
  --warning-soft: #FBF0D6;
  --sidebar: #F3EEE6;
  --sidebar-foreground: #3A322B;
  --sidebar-accent: #E8E0D4;
  --sidebar-border: #E2D9CB;
  --chart-1: #A93F22;
  --chart-2: #B07A10;
  --chart-3: #3B6EA5;
  --chart-4: #5B7F3A;
  --chart-5: #7B6C5E;
}

.theme-mitti.dark {
  --background: #161210;
  --foreground: #F0E9E0;
  --card: #1E1916;
  --popover: #241E1A;
  --primary: #E7845F;
  --primary-foreground: #1D0C05;
  --secondary: #2A231E;
  --secondary-foreground: #F0E9E0;
  --muted: #2A231E;
  --muted-foreground: #AA9E92;
  --accent: #3A2118;
  --accent-foreground: #F4B49B;
  --destructive: #F2877F;
  --destructive-soft: #3A1815;
  --border: #352D26;
  --input: #74675A;
  --ring: #E7845F;
  --success: #7BD08E;
  --success-soft: #142B1B;
  --warning: #EDBE63;
  --warning-soft: #33260B;
  --sidebar: #110E0C;
  --sidebar-foreground: #D3C9BD;
  --sidebar-accent: #221C18;
  --sidebar-border: #29221D;
  --chart-1: #E7845F;
  --chart-2: #E3B24A;
  --chart-3: #7BAEE0;
  --chart-4: #9CC472;
  --chart-5: #A8998A;
}
```

Contrast, Mitti (WCAG AA: 4.5:1 text, 3:1 non-text):

| Mode | Pair | Foreground | Background | Ratio | Needs | Result |
|---|---|---|---|---|---|---|
| light | Body text on page | `#231E1A` | `#FAF7F2` | 15.45:1 | 4.5:1 | pass |
| light | Body text on card | `#231E1A` | `#FFFDFA` | 16.26:1 | 4.5:1 | pass |
| light | Secondary text on page | `#665B51` | `#FAF7F2` | 6.18:1 | 4.5:1 | pass |
| light | Secondary text on card | `#665B51` | `#FFFDFA` | 6.50:1 | 4.5:1 | pass |
| light | Secondary text on muted fill | `#665B51` | `#F1EBE2` | 5.57:1 | 4.5:1 | pass |
| light | Primary button label | `#FFFFFF` | `#A93F22` | 6.14:1 | 4.5:1 | pass |
| light | Primary as link/text on page | `#A93F22` | `#FAF7F2` | 5.74:1 | 4.5:1 | pass |
| light | Text on accent (selected row, chip) | `#7A2A12` | `#F6E3D9` | 7.80:1 | 4.5:1 | pass |
| light | Rail item text | `#3A322B` | `#F3EEE6` | 10.88:1 | 4.5:1 | pass |
| light | Destructive text on page | `#B3261E` | `#FAF7F2` | 6.12:1 | 4.5:1 | pass |
| light | Destructive text on its soft fill | `#B3261E` | `#FCECEA` | 5.70:1 | 4.5:1 | pass |
| light | Success text on its soft fill | `#1F6B3A` | `#E6F2E8` | 5.66:1 | 4.5:1 | pass |
| light | Warning text on its soft fill | `#7A4F00` | `#FBF0D6` | 6.29:1 | 4.5:1 | pass |
| light | Input/checkbox border vs page (non-text) | `#8E8173` | `#FAF7F2` | 3.55:1 | 3.0:1 | pass |
| light | Focus ring vs page (non-text) | `#A93F22` | `#FAF7F2` | 5.74:1 | 3.0:1 | pass |
| light | Hairline divider vs page (decorative, no minimum) | `#E7DFD3` | `#FAF7F2` | 1.24:1 | none | n/a |
| dark | Body text on page | `#F0E9E0` | `#161210` | 15.46:1 | 4.5:1 | pass |
| dark | Body text on card | `#F0E9E0` | `#1E1916` | 14.46:1 | 4.5:1 | pass |
| dark | Secondary text on page | `#AA9E92` | `#161210` | 7.10:1 | 4.5:1 | pass |
| dark | Secondary text on card | `#AA9E92` | `#1E1916` | 6.65:1 | 4.5:1 | pass |
| dark | Secondary text on muted fill | `#AA9E92` | `#2A231E` | 5.90:1 | 4.5:1 | pass |
| dark | Primary button label | `#1D0C05` | `#E7845F` | 7.10:1 | 4.5:1 | pass |
| dark | Primary as link/text on page | `#E7845F` | `#161210` | 6.97:1 | 4.5:1 | pass |
| dark | Text on accent (selected row, chip) | `#F4B49B` | `#3A2118` | 8.40:1 | 4.5:1 | pass |
| dark | Rail item text | `#D3C9BD` | `#110E0C` | 11.78:1 | 4.5:1 | pass |
| dark | Destructive text on page | `#F2877F` | `#161210` | 7.58:1 | 4.5:1 | pass |
| dark | Destructive text on its soft fill | `#F2877F` | `#3A1815` | 6.47:1 | 4.5:1 | pass |
| dark | Success text on its soft fill | `#7BD08E` | `#142B1B` | 8.09:1 | 4.5:1 | pass |
| dark | Warning text on its soft fill | `#EDBE63` | `#33260B` | 8.54:1 | 4.5:1 | pass |
| dark | Input/checkbox border vs page (non-text) | `#74675A` | `#161210` | 3.40:1 | 3.0:1 | pass |
| dark | Focus ring vs page (non-text) | `#E7845F` | `#161210` | 6.97:1 | 3.0:1 | pass |
| dark | Hairline divider vs page (decorative, no minimum) | `#352D26` | `#161210` | 1.38:1 | none | n/a |

## Direction C: Ink (Sharp, fast, confident)

Near-monochrome with one saffron signal colour for focus and "needs you". Closest to Grok, Linear and Vercel. Highest density and contrast, best on low-end screens and in sunlight. Risk: cold for non-technical owners; the primary button is black or white rather than a brand colour.

- **Typography**: Inter (UI), Geist Mono. Devanagari: Noto Sans Devanagari. Tight tracking on headings (-0.025em).
- **Radius**: 6px base; buttons 4px; cards 6px; composer 12px.
- **Feel**: Dense, crisp, hairline borders, almost no shadow.

Tokens (mockup swatch row: background, sidebar, primary, accent, foreground):

| Token | Light | Dark |
|---|---|---|
| `--background` | `#FFFFFF` | `#09090B` |
| `--foreground` | `#0A0A0B` | `#F4F4F5` |
| `--card` | `#FFFFFF` | `#101012` |
| `--popover` | `#FFFFFF` | `#16161A` |
| `--primary` | `#0A0A0B` | `#F4F4F5` |
| `--primary-foreground` | `#FFFFFF` | `#09090B` |
| `--secondary` | `#F4F4F5` | `#18181B` |
| `--secondary-foreground` | `#0A0A0B` | `#F4F4F5` |
| `--muted` | `#F4F4F5` | `#18181B` |
| `--muted-foreground` | `#5B5E66` | `#A1A1AA` |
| `--accent` | `#FFF1D6` | `#2E2108` |
| `--accent-foreground` | `#6B3A00` | `#FBBF24` |
| `--destructive` | `#B3261E` | `#F2877F` |
| `--destructive-soft` | `#FCECEA` | `#3A1815` |
| `--border` | `#E6E6E8` | `#27272A` |
| `--input` | `#8B8D94` | `#6B6B73` |
| `--ring` | `#B45309` | `#FBBF24` |
| `--success` | `#1A6B38` | `#6FD38F` |
| `--success-soft` | `#E5F3EA` | `#12301D` |
| `--warning` | `#7A4F00` | `#FBBF24` |
| `--warning-soft` | `#FFF1D6` | `#2E2108` |
| `--sidebar` | `#F7F7F8` | `#060608` |
| `--sidebar-foreground` | `#26272B` | `#C8C8CE` |
| `--sidebar-accent` | `#EBEBED` | `#17171B` |
| `--sidebar-border` | `#E6E6E8` | `#1C1C20` |
| `--chart-1` | `#0A0A0B` | `#F4F4F5` |
| `--chart-2` | `#B45309` | `#FBBF24` |
| `--chart-3` | `#2F6FB5` | `#6FA8E8` |
| `--chart-4` | `#B8456B` | `#E27BA0` |
| `--chart-5` | `#7C7F87` | `#8E8E98` |

CSS (paste into `globals.css`):

```css
.theme-ink {
  --background: #FFFFFF;
  --foreground: #0A0A0B;
  --card: #FFFFFF;
  --popover: #FFFFFF;
  --primary: #0A0A0B;
  --primary-foreground: #FFFFFF;
  --secondary: #F4F4F5;
  --secondary-foreground: #0A0A0B;
  --muted: #F4F4F5;
  --muted-foreground: #5B5E66;
  --accent: #FFF1D6;
  --accent-foreground: #6B3A00;
  --destructive: #B3261E;
  --destructive-soft: #FCECEA;
  --border: #E6E6E8;
  --input: #8B8D94;
  --ring: #B45309;
  --success: #1A6B38;
  --success-soft: #E5F3EA;
  --warning: #7A4F00;
  --warning-soft: #FFF1D6;
  --sidebar: #F7F7F8;
  --sidebar-foreground: #26272B;
  --sidebar-accent: #EBEBED;
  --sidebar-border: #E6E6E8;
  --chart-1: #0A0A0B;
  --chart-2: #B45309;
  --chart-3: #2F6FB5;
  --chart-4: #B8456B;
  --chart-5: #7C7F87;
}

.theme-ink.dark {
  --background: #09090B;
  --foreground: #F4F4F5;
  --card: #101012;
  --popover: #16161A;
  --primary: #F4F4F5;
  --primary-foreground: #09090B;
  --secondary: #18181B;
  --secondary-foreground: #F4F4F5;
  --muted: #18181B;
  --muted-foreground: #A1A1AA;
  --accent: #2E2108;
  --accent-foreground: #FBBF24;
  --destructive: #F2877F;
  --destructive-soft: #3A1815;
  --border: #27272A;
  --input: #6B6B73;
  --ring: #FBBF24;
  --success: #6FD38F;
  --success-soft: #12301D;
  --warning: #FBBF24;
  --warning-soft: #2E2108;
  --sidebar: #060608;
  --sidebar-foreground: #C8C8CE;
  --sidebar-accent: #17171B;
  --sidebar-border: #1C1C20;
  --chart-1: #F4F4F5;
  --chart-2: #FBBF24;
  --chart-3: #6FA8E8;
  --chart-4: #E27BA0;
  --chart-5: #8E8E98;
}
```

Contrast, Ink (WCAG AA: 4.5:1 text, 3:1 non-text):

| Mode | Pair | Foreground | Background | Ratio | Needs | Result |
|---|---|---|---|---|---|---|
| light | Body text on page | `#0A0A0B` | `#FFFFFF` | 19.79:1 | 4.5:1 | pass |
| light | Body text on card | `#0A0A0B` | `#FFFFFF` | 19.79:1 | 4.5:1 | pass |
| light | Secondary text on page | `#5B5E66` | `#FFFFFF` | 6.49:1 | 4.5:1 | pass |
| light | Secondary text on card | `#5B5E66` | `#FFFFFF` | 6.49:1 | 4.5:1 | pass |
| light | Secondary text on muted fill | `#5B5E66` | `#F4F4F5` | 5.90:1 | 4.5:1 | pass |
| light | Primary button label | `#FFFFFF` | `#0A0A0B` | 19.79:1 | 4.5:1 | pass |
| light | Primary as link/text on page | `#0A0A0B` | `#FFFFFF` | 19.79:1 | 4.5:1 | pass |
| light | Text on accent (selected row, chip) | `#6B3A00` | `#FFF1D6` | 8.43:1 | 4.5:1 | pass |
| light | Rail item text | `#26272B` | `#F7F7F8` | 13.94:1 | 4.5:1 | pass |
| light | Destructive text on page | `#B3261E` | `#FFFFFF` | 6.54:1 | 4.5:1 | pass |
| light | Destructive text on its soft fill | `#B3261E` | `#FCECEA` | 5.70:1 | 4.5:1 | pass |
| light | Success text on its soft fill | `#1A6B38` | `#E5F3EA` | 5.72:1 | 4.5:1 | pass |
| light | Warning text on its soft fill | `#7A4F00` | `#FFF1D6` | 6.38:1 | 4.5:1 | pass |
| light | Input/checkbox border vs page (non-text) | `#8B8D94` | `#FFFFFF` | 3.31:1 | 3.0:1 | pass |
| light | Focus ring vs page (non-text) | `#B45309` | `#FFFFFF` | 5.02:1 | 3.0:1 | pass |
| light | Hairline divider vs page (decorative, no minimum) | `#E6E6E8` | `#FFFFFF` | 1.25:1 | none | n/a |
| dark | Body text on page | `#F4F4F5` | `#09090B` | 18.10:1 | 4.5:1 | pass |
| dark | Body text on card | `#F4F4F5` | `#101012` | 17.29:1 | 4.5:1 | pass |
| dark | Secondary text on page | `#A1A1AA` | `#09090B` | 7.76:1 | 4.5:1 | pass |
| dark | Secondary text on card | `#A1A1AA` | `#101012` | 7.42:1 | 4.5:1 | pass |
| dark | Secondary text on muted fill | `#A1A1AA` | `#18181B` | 6.91:1 | 4.5:1 | pass |
| dark | Primary button label | `#09090B` | `#F4F4F5` | 18.10:1 | 4.5:1 | pass |
| dark | Primary as link/text on page | `#F4F4F5` | `#09090B` | 18.10:1 | 4.5:1 | pass |
| dark | Text on accent (selected row, chip) | `#FBBF24` | `#2E2108` | 9.41:1 | 4.5:1 | pass |
| dark | Rail item text | `#C8C8CE` | `#060608` | 12.16:1 | 4.5:1 | pass |
| dark | Destructive text on page | `#F2877F` | `#09090B` | 8.10:1 | 4.5:1 | pass |
| dark | Destructive text on its soft fill | `#F2877F` | `#3A1815` | 6.47:1 | 4.5:1 | pass |
| dark | Success text on its soft fill | `#6FD38F` | `#12301D` | 7.77:1 | 4.5:1 | pass |
| dark | Warning text on its soft fill | `#FBBF24` | `#2E2108` | 9.41:1 | 4.5:1 | pass |
| dark | Input/checkbox border vs page (non-text) | `#6B6B73` | `#09090B` | 3.77:1 | 3.0:1 | pass |
| dark | Focus ring vs page (non-text) | `#FBBF24` | `#09090B` | 11.92:1 | 3.0:1 | pass |
| dark | Hairline divider vs page (decorative, no minimum) | `#27272A` | `#09090B` | 1.34:1 | none | n/a |

## Recommendation: Neem

1. **Fit for the audience.** A teal-green, cool, calm UI reads as "money and trust" to an Indian shop owner and does not compete with WhatsApp or look like a startup toy. Mitti is warmer but borrows Claude and Pancake mood too closely; Ink is great for power users but our first two clients are owners, not engineers.
2. **Continuity.** The existing `ui/styles.css` already uses `#0f6b63`; operators keep their bearings.
3. **Legibility and density.** Highest effective density for tables and chat of the two non-monochrome options; all text pairs pass AA, most pass AAA (foreground on background is above 15:1 in both modes).
4. **Dark mode** is a deep green-black (`#0E1413`), not pure black: easier on OLED low-end phones and keeps the teal identity.
5. **Escape hatch.** Because tokens are CSS variables, Mitti or Ink can be shipped later as a per-workspace "appearance" option for almost no cost.

Primary colour use rule: primary fills are reserved for the single main action on a screen, the assistant avatar, selected nav indicator and progress. Everything else is neutral. Semantic colours (success, warning, destructive) only appear with a word or icon.

## Notes on the checks

- Ratios are WebAIM/WCAG 2.x contrast ratios computed from sRGB relative luminance. Alpha overlays are avoided in text colours so ratios are exact.
- `--input` is darker than `--border` on purpose: form control outlines must reach 3:1 (WCAG 1.4.11). `--border` is for decorative dividers only and is exempt.
- The mockup uses `color-mix()` for focus glow and selected-node halo only (decorative); Tailwind v4 supports the same.
- Not yet checked: text over images (none planned), data-visualisation colour pairs (chart colours need a direct-label or pattern fallback; do not rely on hue alone), and APCA. Run an automated pass (axe) once built.
