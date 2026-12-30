# Design system

One set of tokens and one type family for the dashboard (`apps/web`), the website and the user docs (`apps/site`). The detailed public panel reference is [craftpanel.vctr.site/docs/design-system/](https://craftpanel.vctr.site/docs/design-system/); this page is the contributor entry point and also covers website branding and illustrations. The old `/docs/reference/design-system/` URL remains as a pointer.

## Panel reference

- [Foundations](https://craftpanel.vctr.site/docs/design-system/foundations/): exact token values resolved from the source, type hierarchy, spacing, corners and panel icons.
- [Components](https://craftpanel.vctr.site/docs/design-system/components/): shared React APIs, variants, sizes, form composition and overlays.
- [Layout and data](https://craftpanel.vctr.site/docs/design-system/layout-and-data/): shell dimensions, responsive composition, settings, charts, lists and console patterns.
- [States and accessibility](https://craftpanel.vctr.site/docs/design-system/states-and-accessibility/): lifecycle mapping, request states, permissions, contrast and interaction review requirements.
- [Implementation](https://craftpanel.vctr.site/docs/design-system/implementation/): source map, token aliases, composition and verification workflow.

The documentation specimens are static Astro examples using the shared tokens; the panel continues to use the React primitives in `@craftpanel/ui`. Recommendations and review requirements are distinguished from existing behaviour and are not a claim of a complete accessibility audit.

## Where things live

| File | What |
| --- | --- |
| `packages/ui/src/styles/tokens.css` | Palette, semantic colours (light default, dark under `.dark` / `[data-theme="dark"]`), font stacks, radii. The single source. |
| `packages/ui/src/styles/fonts.css`, `packages/ui/src/styles/fonts/` | `@font-face` for the website and the OG image: Inter, Mona Sans and Mona Sans Mono as committed variable WOFF2 files (with their licences), Geist Serif from the official `geist` package in `packages/ui/node_modules`. |
| `apps/web/src/app/layout.tsx` | The dashboard loads the same files through `next/font/local` and Geist Serif through `geist/font/serif` (next/font: preloading, fallback metrics). |
| `apps/web/src/app/globals.css` | Maps the tokens to the dashboard's Tailwind theme (`bg-background`, `text-brand-text`, `font-serif`, `rounded-lg`, …). |
| `apps/site/src/styles/landing.css` | The website's names for the tokens (top of the file) and the shared pieces: buttons, nav, terminal, demos, scenes, FAQ, footer. |
| `apps/site/src/styles/frame.css` | The framed layout of the home page and the guides: rails, rows, cells, the dashboard mock, night scenes. |
| `apps/site/src/styles/docs.css` | Starlight's `--sl-*` variables on the tokens. |
| `apps/site/scripts/og.html` | Social preview image; regenerate with `node apps/site/scripts/og.mjs`. |
| `apps/web/src/components/logo.tsx`, `apps/site/src/components/Mark.astro` | The mark, inline so its top face follows the theme. `logo.tsx` also holds the dashboard's `Wordmark`; `apps/site/src/components/Wordmark.astro` is the website's. |
| `apps/site/src/lib/scenes.ts`, `apps/site/src/components/Iso.astro` | Original, code-drawn isometric hardware and worlds; sharp at any size, no image downloads. |
| `apps/site/src/components/RuntimeDiagram.astro` | Interactive update & runtime showcase: a panel update or rollback leaves the illustrated Minecraft runtime and players online. |
| `apps/*/public/favicon.*`, `apple-touch-icon.png`, `apps/site/src/assets/mark-on-*.svg` | Files from the brand package (v1.0), unchanged. |

All fonts are self-hosted (SIL Open Font License). Never load them, or anything else, from a CDN: the dashboard promises no third-party requests. Inter comes from the official [Inter 4.1 release](https://github.com/rsms/inter/releases/tag/v4.1) (`web/InterVariable.woff2`), Mona Sans and Mona Sans Mono from the official [Mona Sans 2.0.27 webfonts](https://github.com/github/mona-sans/releases/tag/v2.0.27) (`MonaSansVF[opsz,wght].woff2`, `MonaSansMonoVF[wght].woff2`); to update them, replace the files in `packages/ui/src/styles/fonts/` and their licences. To update Geist Serif, bump `geist` in `packages/ui` and `apps/web` together.

## Type

| Family | Weight | Used for |
| --- | --- | --- |
| **Mona Sans** (variable, optical size) | 500 headers, 600 only for the wordmark | Headers and displays (`--cp-font-display`): page, section, card and dialog titles (`h1`–`h3`), hero and `.display` titles, the wordmark. |
| **Inter** (variable, optical size) | 400 body, 500 labels, 600 only for small emphasis | Everything else by default: body text, UI labels, buttons, forms, tables. |
| **Mona Sans Mono** (variable) | 400–500 | Console, logs, commands, paths, ports, versions, metrics, section numbers and labels, comparison table. |
| **Geist Serif** | 400 only | Human voice: the "What's new" dialog title and the project statement on the website. Nothing else. |

Keep weights low: nothing above 600. Headers use **Mona Sans** at 500 with negative tracking; precision comes from size and spacing, not weight. Serif ships a single weight and `font-synthesis-weight: none` is set globally, so give it `font-normal` instead of inheriting a bold one. The wordmark is Mona Sans 600 next to the mark (the brand package's Archivo wordmark is not used).

Sans tracking is negative: `--cp-tracking-body` −0.005 em for Inter body and UI text, `--cp-tracking-heading` −0.012 em for Mona Sans headings, and `--cp-tracking-display` −0.02 em (−0.025 em on the hero H1) for large display headers. Mona Sans already tightens at large sizes through its optical-size axis, so keep its tracking milder than Inter Display's used to be. Mono commands and console output retain normal tracking for legibility.

On the landing page, keep a clear size step between levels so headings do not compete: hero `clamp(48px, 5vw, 72px)`, section headings `clamp(32px, 3.5vw, 48px)`, feature card headings `22px`, body copy `16px` (`line-height: 1.55`), and technical labels `12–13px` Mona Sans Mono.

## Colour

Warm greys ("deepslate" dark, "sandstone" light) carry the UI. Three colour roles, never mixed:

- **Brand: Signal green** `#5bbf4a`, the prompt colour of the logo (`--cp-brand`, `--cp-brand-text`, `--cp-brand-button`). "Update available", setup, website calls to action, terminal prompts. Not for buttons or links inside the dashboard.
- **Accent: neutral** (`--cp-accent`). Dark ink in light mode, light ink in dark mode. Focus rings, selection and active controls; links are underlined. Amber is reserved for state.
- **Status fills, identical in both themes:** Signal `#5bbf4a` running, Amber `#e8b04a` starting, Ember `#ef5a4f` crashed, Ash `#9aa1a8` stopped (`--cp-status-*`). Brand and running share the same green.
- **Status text:** `--cp-success`, `--cp-warning`, `--cp-danger`, `--cp-neutral` use the same colours in dark mode and darker ink steps in light mode for readable text. Use status fills for dots and bars, ink tokens for small text.

Contrast (WCAG 2.x, on background / surface):

| Token | Light | Dark |
| --- | --- | --- |
| `fg` | #1c1b18 · 15.3 / 16.5 | #ece8df · 14.8 / 13.1 |
| `fg-muted` | #5f5a52 · 6.1 / 6.5 | #a8a197 · 7.1 / 6.3 |
| `brand-text`, `success` | #2f6b25 · 5.7 / 6.2 | #5bbf4a · 7.7 / 6.9 |
| `accent` | #1c1b18 · 15.3 / 16.5 | #ece8df · 14.8 / 13.1 |
| `warning` | #8a5a00 · 5.3 / 5.7 | #e8b04a · 9.2 / 8.2 |
| `danger` | #b8321f · 5.3 / 5.7 | #ef5a4f · 5.4 / 4.8 |
| `neutral` | #5c636a · 5.4 / 5.8 | #9aa1a8 · 6.9 / 6.1 |
| `console-muted` on the console | #9a9488 · 5.8 | #9a9488 · 6.4 |

Buttons: brand button 7.6 (light, white text) / 7.3 (dark, dark text). Any new pair must reach 4.5:1 for text and 3:1 for essential UI boundaries; recheck after changing a hex value. Status dots have adjacent text labels; their exact palette fills are not small-text colours on light surfaces.

## Shape and spacing

- Radii: `--cp-radius-sm` 2 px (badges, inputs' inner parts), `--cp-radius` 4 px (buttons, inputs), `--cp-radius-lg` 6 px (cards, panels, dialogs). Tailwind's `rounded-xl/2xl` map to 6 px, so nothing gets rounder.
- Spacing follows Tailwind's 4 px scale. Prefer sections with dividers over nested cards.
- All dividers and underlines are solid. The hero underline is a 6 px Signal bar.
- Hard offset shadows on the website mean active/selected: selected software, hover/focus on interactive cards, open hotspot tooltips. Static terminals and the avatar stay flat. Object shadows are the exception: the isometric scenes' cast shadow, and in the frame the dashboard mock and the demos, which sit on the dot grid like objects on a table.
- The dashboard stays flat (borders, no shadows except overlays).
- Landing-page feature displays share a single outer frame with 1 px internal dividers. The live console, unified update & runtime continuity showcase, backup and add-on demos align to that grid; compact features close the frame. On mobile the same frame stacks in reading order.

## Dashboard presentation

- UI locale is `APP_LOCALE` in `packages/shared/src/meta.ts` (currently English). Relative times and dates use it, never the browser's preferred language.
- Activity icons follow event kind: running = Signal, starting = Amber, stopped = Ash, crashed = Ember. Updates and installs are neutral. Failures retain warning/error emphasis.
- Connection addresses list physical LAN first, then VPN and virtual adapters with product labels. Classification uses known adapter names; renamed or unrecognised adapters can remain generic. A private IP range alone does not identify VirtualBox or Tailscale. The access policy still uses IP/CIDR rules independently of these display labels.
- Console output has 16 px inner spacing, including above the first line; live-connection and severity colours use shared status tokens.
- Compact activity feeds stay within the neighbouring content column on desktop, with an internal keyboard-accessible scroll region. On mobile they cap at 320 px. Events arrive newest first and server events refresh the overview immediately; the full activity page remains paginated.

### Phones

The dashboard must work from 320 px on, with a finger. The shared parts do most of it; `E2E_MOBILE=1 pnpm test:e2e` (also with `E2E_BROWSER=webkit`) opens every page and fails on what doesn't fit.

- Width: `globals.css` bounds implicit grid columns; write `minmax(0,1fr)`, never a bare `1fr`, in `grid-cols-[…]`, and give flex children with text `min-w-0`. Break prose with `[overflow-wrap:anywhere]`; `break-all` is for addresses and hashes.
- More tabs or options than fit: `cp-swipe` (built into `TabsList` and `SegmentedControl`). For a row of links add `useCurrentInRow`, so the current one stays in sight.
- Tables: `cp-table` turns rows into a compact list below 640 px. Give cells that need it a `data-label`, and the cell with the menu `cp-row-actions`.
- Touch: `pointer-coarse:` makes controls larger, at least 32 px high, without changing the density for a mouse. Fields get 16 px text there, or iOS zooms in. Nothing may appear on hover only.

## The mark

An isometric block with a console prompt, from the brand package. Its colours are its own and don't follow the tokens, except the top face: `#C6CBC5` on light surfaces, `#E6E8E3` on dark ones. Never colour the top face green, never distort or decorate it. The isometric Minecraft scenes on the website are the world, not the mark; their grass stays grass-block green.

## The wordmark

The name is shown as a wordmark, not as the mark next to plain text: "Craft" in Mona Sans 600, "Panel" in Mona Sans 400, and a Signal green underscore after it, the cursor of the console prompt in the mark (width 0.52 em, height 0.12 em, 0.1 em below the baseline). It is used for the name in the sidebar, the mobile header, the website's navigation, footer and showcase, the documentation header and the social preview; size comes from the font size around it (19 px in the sidebar, 23 px in the website's navigation). The cursor blinks three times when the page opens and keeps blinking while the name is hovered; it never blinks for reduced motion. The block mark appears on its own: loading state, sign-in, favicons and app icons. Don't put the mark next to the wordmark, and don't colour the cursor anything but Signal green.

## Product illustrations

Technical cutaways and isometric scenes explain ownership and process boundaries. Hardware has recognisable details: PCB traces, sockets and mounting pads, PC cooling fans, rack ears and screws. Small shelters, paths and terrain make the world feel inhabited without official Minecraft assets.

The runtime illustration contrasts a reconnecting control panel with uninterrupted game processes. Its restart is a local demonstration; it never sends a command to an actual server. Keep the maintenance limit in the adjacent copy: updating the runtime itself requires a planned stop. The houses represent worlds, not containers or a claim of per-server OS isolation.

**Drawing language.** The technical graphics read like a datasheet: one outer frame, 1 px dividers, a tab on the frame edge, 5 px registration squares in the corners (`.dl-marks`, `.dl-tab` in `landing.css`), mono captions with real values. Two registers carry meaning. Filled voxel scenes are the Minecraft side (worlds, houses, players); outlined isometric drawings (`<Iso outline>`, styled by `.iso-line`) are the CraftPanel side (processes, layers, data). Outlines fill with the surface colour so they hide what is behind them, strokes use `--line-strong`, and only what is active turns `--fg` or Signal green; nothing glows, except the night scenes below. Outline drawings stand on one 5×5 plate and carry an invisible "ghost" box, so they all render at one scale and baseline.

**The frame.** The home page and the guides (`frame.css`) sit in one frame with 1 px rails; rows are split by full-width rules with a crosshair where a rule meets a rail, and cells inside a row by hairlines (a 1 px gap over `--line`, so cells need an opaque background and must not fade in on their own). Visual cells (`.cell-vis`) sit on a 16 px dot grid with a pool of light under the drawing; the dashboard mock sits on the 48 px hairline grid. Demos inside a visual cell are surfaces with a hard 8 px object shadow. A feature chapter is two equal halves: the text with its mono key/value facts underneath (facts say where they hold), and one large visual that starts level with the heading and stays in view (`position: sticky`) while the text is read. Headings in the frame are 32–40 px.

**Section numbers.** Every section below the hero carries a number tag (`.sec-no`), in page order: 01 server software, 02–08 the feature chapters, 09 more, 10 hardware, 11 hosting choices, 12 project, 13 questions, 14 install. The chapter index repeats the chapter numbers; from 1280 px down it shows only the numbers, and below 980 px it is hidden.

**Calls to action.** A page's main action is `.btn-brand` (Signal green fill, `--cp-signal-night` text), the same green as the navigation's Install and the terminal's copy button. `.btn-ink` stays for actions inside demos, which stand for the dashboard, where green is not a button colour.

**Machines at one scale.** `<Iso fit={{ w, h }}>` gives a drawing a minimum size in page-grid px: a smaller scene is centred and stands on the bottom edge, so drawings that share a `fit` render at one scale and baseline (the hardware cards use it, so a Pi is flatter than a PC instead of being blown up). Each machine carries one grass block: the world it runs. **Night scenes:** in dark mode, scenes with class `night` are dimmed and their windows, LEDs and data packets glow; that is the only place where anything glows, and only light sources may.

**Two-tone headings, cages and meters.** A heading can end in a second sentence in muted ink (`<span class="dim">`) that steps back from the first. Limits in a scene are glass boxes (class `cage` on a box): a faint tint and `--line-strong` edges over the world they contain; one at its cap turns amber (a state, so it may blink in `steps()`). Meters under a drawing fill in blocks like the experience bar, in muted ink, amber at the cap. The feature chapters share a sticky index (`.chapter-index` in `frame.css`, marked by `landing.ts` for the chapter in the middle of the screen); below 980 px the index is hidden.

**Website icons** (no icon font): `UiIcon.astro`, paths in `lib/ui-icons.ts`, one colour on a 24×24 grid of 2-unit pixels, used at 12, 24, 36 or 48 px. Server software is not shown as icons but as small voxel scenes (`softwareScenes` in `lib/scenes.ts`): each software stands on the same floating 3×3 island with a ghost box above it, and what stands on the island says what it is for (plugins in sockets, a purpur pillar, a woven mat, an anvil, an untouched oak, a proxy cabled to three servers). Most UI icons are from [pixelarticons](https://github.com/halfmage/pixelarticons) 2.4.2 (MIT, © Gerrit Halfmann; licence in `apps/site/src/assets/pixelarticons-LICENSE.txt`); the seal, cup and mod icons are drawn on the same grid and stroke weight because the set has none.

Scenes move in small loops that show the product working (floating island and rising data packets on the Pi, activity LEDs, smoke, walking players, the dashboard link pulse that stops during an update, a scrolling TPS line). Motion hooks are classes on boxes in `apps/site/src/lib/scenes.ts` (`float`, `packet`, `smoke`, `walker`, `window`, `water`, `led`, `led-act`), styled under "scene motion" in `landing.css`: transforms on a box's `<g>`, colour and opacity on its polygons. `landing.ts` pauses scenes off-screen (`data-paused`).

Scroll motion (under "scroll motion" in `landing.css`, driven by `landing.ts`) has two registers: interface motion eases out smoothly (tokens `--ease-out`, `--dur-*`, `--stagger` in `:root`), things made of blocks move in `steps()`. Scroll-linked effects sit behind `@supports (animation-timeline: …)`; without support the page shows the finished state. Reduced motion stops all of it. What actually moves today is listed below; keep that list in step with the code.

**Landing page motion: current state (updated 2026-11-15, Chromium at 390 and 1440 px).** Measured by scrolling the page and recording which elements run an animation or transition; 175 elements reveal and all of them fire at both widths. Rule: frames and hairlines stay put, the *content* of a cell rises (a transform on a cell would show the line colour behind it).

| Kind | What | Where |
| --- | --- | --- |
| On load (CSS only, `rise`) | Hero: kicker and headline at once, lead, buttons and platform line after 80 ms steps, the drawing and its tag | Hero |
| Reveal on scroll (`data-reveal` → `.is-in`, once; `--i` rank among what arrives together, `--k` position in the cell, 50 ms each) | Number tag, heading, lead and paragraphs of every section head; the lanes, hops, comparison rows (marks drop in with `steps(3)`), FAQ entries, project facts and install steps; the statement, the dashboard mock and its caption, the islands and text of the software cards, the "More" cells, the facts under each chapter text, hardware cards, the drawings and demos of chapters 02-08 (not lanes/hops, which rise one by one, and not the performance meter, which has its own entrance), the install terminal and links | Everything below the hero |
| Blocks in steps | The islands of the software cards drop in with `steps(4)`; on hover an island lifts 4 px (`translate`) | Server software (01) |
| Scroll-linked (CSS view timeline, behind `@supports`) | Drawings drift ±18 px against the scroll (`translate`, so it combines with the reveal's `transform`); the hero drawing lags behind the page as the hero leaves; experience bar and level chip in the nav | Chapter and hardware drawings, hero, nav |
| Demo that starts when 35 % of it is visible (`onVisible`) | Plugin search typing, console log lines, assistant conversation, performance meter | Plugins (05), performance (06), assistant (07), hero dashboard |
| Terminal that plays once 40 % of it is visible (`<Terminal autoplay>`) | Types the install command, then prints the installer's output; the output's room is kept from the start, so nothing jumps | Install (14) |
| Demo that runs on a button | Panel update and failed update, backup restore, assistant approve and decline | Updates (03), backups (04), assistant (07) |
| Loops in the drawings (CSS, paused off-screen by `data-paused`) | Floating island, smoke, windows, LEDs, water, data packets, walking players, update link pulse, cage-hot meters, caret and console blink | Hero, isolation (02), updates (03), hardware (10) |

Phone and desktop behave the same except: the dashboard's tick-time chart (`.dc-spark`, `.mock-spark-cell`) is hidden below 980/720 px and the dashboard's side navigation below 1100 px, so their transitions don't run on a phone; below 720 px the reveal rises 12 px instead of 16 px, takes 480 ms and headings don't blur; the comparison turns into cards. Without JavaScript, without view timeline support or with reduced motion the page shows its finished state.

Rules for new motion: reveal content, not cell frames; never set `filter` in a reveal (the scenes carry their cast shadow and night dimming in `filter`); an element that already uses `.is-in` for its own state (`.demo-perf`, `.demo-plugins li`, `.ai-row`, `.dc-log li`, `.term-line`) is not revealed; use the `translate` property for scroll-linked drift so `transform` stays free. `@keyframes rise` is used for the hero.

Use semantic tokens for frames, controls and text in both themes. Materials inside the artwork may keep their own shades. Respect reduced motion, keep labels outside small SVG geometry and retain the same scene on mobile. Avoid glow effects, third-party art and extra illustration libraries.

## Rules of thumb

- Use semantic tokens (`--cp-fg`, `bg-surface`, `text-brand-text`), not palette steps, in components.
- A new colour starts in `tokens.css` with a light and a dark value, then gets a name in `globals.css` / `landing.css` / `docs.css` as needed, then a row in the contrast table here and on the website page.
- No palette colours (`text-sky-300`, `bg-neutral-800`), no `white/…` or `black/…` borders and fills, and no hex values in dashboard components: use the semantic tokens, and `console-fg`/`console-muted` inside the console. Status fills are never text colours; text on a status or accent fill uses `text-background` or the matching `-foreground` token.
- Cards, skeletons and panels use `rounded-lg` (6 px). `rounded-xl` renders the same but hides the intent; pills (`rounded-full`) are for dots, avatars and progress bars.
- Headings are Mona Sans 500 (`font-medium`), never `font-semibold`, and the tracking comes from the base style, not a `tracking-tight` class.
- A choice between a few cards uses `ChoiceCard` in a `role="group"`; never a hand-made `<button>` with its own selected style, and never `window.confirm` (use `ConfirmDialog`). Times and numbers go through `formatClock`, `formatTime` and `formatNumber` (`apps/web/src/lib/format.ts`), never a bare `toLocaleString()` or a hard-coded locale.
- A switch between a few options always glides: use `SegmentedControl` (options side by side) or `Tabs` (swaps a panel) from `@craftpanel/ui`, never a hand-made row of `aria-pressed` buttons with a background that jumps. Both share `SlidingIndicator` (`packages/ui/src/segmented.tsx`), which follows whichever item is marked selected (`data-state="active"`, `aria-pressed`, `aria-checked` or `aria-selected`), skips the first placement and honours reduced motion. Anything new that behaves like a switch uses it too.
- After visual changes, refresh the OG image. The dashboard in the hero is rebuilt in HTML (`components/home/DashboardMock.astro`); keep it in step when the overview changes.
