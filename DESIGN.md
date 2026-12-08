# Design

The Sgent UI is an **instrument panel**: warm near-black surfaces in a few
close steps, hairline borders, generous type, and one electric-lime signal
colour that only marks what is live or actionable. It's a tool people keep
open for hours, so it stays calm; the signal colour does the pointing.

Tokens live in `packages/web/src/index.css` (`@theme`) and are used as
Tailwind classes (`bg-ink-900`, `text-fg-muted`, `bg-signal`, …). Use them
instead of raw colours.

## Colour

| Token | Value | Use |
|---|---|---|
| `ink-950` | `#0a0a0b` | App background; wells (preview, editor, terminal) |
| `ink-900` | `#101012` | Panels: sidebar, chat, workspace header |
| `ink-850` | `#151518` | Raised: cards, menus, dialogs, inputs |
| `ink-800` | `#1b1b1f` | Selected tab, user messages |
| `ink-700` / `ink-600` | `#26262c` / `#34343c` | Disabled buttons, scrollbars |
| `fg` | `#ededf0` | Primary text |
| `fg-muted` | `#a3a3ad` | Secondary text, idle controls |
| `fg-subtle` | `#6c6c77` | Hints, icons, metadata |
| `fg-faint` | `#47474f` | Section labels, placeholders, timestamps |
| `signal` | `#c8f560` | The accent: primary buttons, active marker, running/working states, focus ring, links. Text on it: `signal-ink` |
| `ok` | `#6ee7a0` | A server is up, a step finished, deployed |
| `warn` | `#f5c451` | Needs your approval, unsaved, bypass mode |
| `danger` | `#ff6b6b` | Failed, denied, destructive actions |
| `info` | `#8ab4ff` | Allowed (rule matched) |

Borders are white at low alpha, not greys: `white/[0.06]` between panels,
`white/[0.08–0.1]` around cards and controls. Raised layers get a soft
shadow; nothing else does. The app background carries a faint grain and a
lime glow in the top-left corner (`.grain`).

**One accent.** Don't introduce another hue for emphasis. If something needs
attention it's either signal (act/live), warn (decide), or danger (lost/failed).

## Type

| Role | Font | Size |
|---|---|---|
| UI and prose | Instrument Sans (variable) | 13–14 px; 12.5 px in dense rows; 11 px uppercase `tracking-[0.12em]` for section labels |
| Display | Instrument Serif, often italic | Wordmark, home headline (44–56 px), empty-state titles (24–26 px) |
| Code, paths, commands | JetBrains Mono (variable) | 12–12.5 px; 13 px in the editor and terminal |

Fonts are bundled (`@fontsource*`), never loaded from a CDN — self-hosted
installs work offline. Assistant prose uses line-height 1.7; UI text 1.4–1.5.

## Spacing and shape

A 4 px grid. Headers are 56 px (`h-14`) across sidebar, chat and workspace so
their bottom borders line up. Radii: 6 px small controls, 8–12 px buttons and
rows, 16 px cards, messages and dialogs, full for pills and status dots.

## Layout

Chat-first, three columns:

1. **Sidebar** (264 px): wordmark, New session, sessions by recency (title,
   status, relative time, ⋯ menu), sign out. Below 1100 px wide it becomes a
   slide-over drawer, closed by default.
2. **Chat** (resizable, ~42 %): header (title — click to rename —, permission
   mode, ⋯ menu), messages in a 760 px column, permission prompt, composer.
3. **Workspace**: Preview / Code / Terminal tabs. All three stay mounted
   (switching keeps terminal output, editor state and the running preview).

No session open → the home screen: serif headline, a composer that creates a
session and sends the first message, starter ideas.

## Components

- **Buttons** — primary: `bg-signal text-signal-ink`, semibold, 32–44 px tall;
  secondary: `bg-white/[0.06]` with a hairline border; quiet: text only with a
  hover wash; destructive: `text-danger` (or `bg-danger-strong` in a dialog).
- **Icon buttons** — 24–32 px square, `text-fg-subtle`, hover `bg-white/[0.06]`,
  always with `aria-label` and `title`. Icons come from `components/Icon.tsx`
  (1.6 px stroke); no emoji in the UI.
- **Session row** — title + one status line. Active: `bg-white/[0.06]` and a
  2 px signal bar on the left. Working: breathing signal dot. Asleep: moon.
- **Messages** — user: right-aligned `ink-800` card with a hairline border;
  assistant: plain prose, no bubble, streaming caret in signal. Turn endings
  and dividers are thin rules with a small label.
- **Tool card** — one 36 px row: tool icon, verb (Run, Write, Edit…), the
  subject in mono, status dot + label, chevron. Expands to input and result
  (mono, max 288 px tall). Failed/denied rows get a faint danger tint.
- **Permission prompt** — amber card above the composer: what the agent wants
  to do and on what, then Allow once (primary), Allow this session, Always
  allow, and Deny on the right. Details reveal the full input and the
  "remember for" pattern. Never auto-focused (an Enter meant for the composer
  must not approve anything).
- **Deploy card** — green-tinted card with the URL in mono, Copy and Open.
- **Preview** — URL bar (status dot, host in mono, port chip), the app in a
  rounded well; empty, asleep, crashed and blocked states each say what
  happened and what to do.
- **Menus** — anchored, portalled, `ink-850/95` with blur; arrow keys move,
  Enter selects, Escape closes. Destructive items last, in danger.
- **Confirm dialog** — for anything that loses data (Clear chat, Delete
  session): states what goes and what stays; focus starts on Cancel; Escape
  or a click outside cancels.
- **Toasts** — bottom right, raised card with an icon; errors in danger.
- **Empty states** — an icon tile, a serif line, one sentence of guidance.

## Motion

Short and purposeful: `animate-rise` (6 px up + fade, 320 ms) for things that
appear (rows, cards, menus, dialogs), `animate-fade` for overlays,
`animate-breathe` for live states (working, needs approval, new preview), a
scanning bar while the preview loads. Staggered entrance only on the home
screen and the session list. Everything respects `prefers-reduced-motion`.

## Accessibility

- Keyboard first: every action is a button or link; one visible focus ring
  (`:focus-visible`, signal, 2 px offset); menus and dialogs trap and return
  focus sensibly.
- Tabs use `role=tablist/tab/tabpanel`; the file tree `role=tree/treeitem`;
  the chat log `aria-live=polite`; dialogs `role=alertdialog`.
- Text contrast: `fg` and `fg-muted` pass WCAG AA on every surface; `fg-subtle`
  and `fg-faint` are for non-essential metadata only.
- Status is never colour alone: dots come with a label or an accessible name.
