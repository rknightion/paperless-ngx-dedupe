---
name: m7kni
version: "3.0"
description: >-
  Orbit for m7kni. Space Grotesk, Deep teal navigation, mint selection and Marigold actions.
  Compact lists, soft corners, Phosphor duotone icons and Glide motion.
colors_light:
  bg-canvas: "#ffffff"
  bg-surface: "#f2f7f7"
  bg-raised: "#f6fafa"
  bg-hover: "#eef5f5"
  bg-selected: "#d3f3ec"
  bg-track: "#bbd5d4"
  bg-inverse: "#003f40"
  bg-accent: "#00645c"
  bg-accent-soft: "#d3f3ec"
  bg-action: "#ffbf47"
  bg-action-destructive: "#a02b21"
  bg-nav: "#003f40"
  bg-nav-hover: "#004c50"
  bg-nav-selected: "#8cebd2"
  fg-default: "#102e2e"
  fg-soft: "#405860"
  fg-muted: "#405d5d"
  fg-faint: "#667f79"
  fg-on-accent: "#ffffff"
  fg-on-inverse: "#ffffff"
  fg-on-action: "#332100"
  fg-on-action-destructive: "#ffffff"
  fg-on-nav: "#ffffff"
  fg-on-nav-link: "#65e6cb"
  fg-on-nav-muted: "#b4cdc8"
  fg-on-nav-selected: "#003532"
  border-default: "#d0e2e2"
  border-strong: "#667f79"
  border-action: "#b4792b"
  border-action-destructive: "#a02b21"
  border-on-nav: "#7b9993"
  status-ok: "#155d3a"
  status-ok-bg: "#e2f6ec"
  status-warn: "#7c4304"
  status-warn-bg: "#fff0d6"
  status-fail: "#a02b21"
  status-fail-bg: "#ffebe7"
  status-running: "#005d5b"
  status-running-bg: "#d8f5ef"
  status-queued: "#005d5b"
  status-queued-bg: "#d8f5ef"
  status-retired: "#405860"
  status-retired-bg: "#edf3f4"
  status-info: "#405860"
  status-info-bg: "#edf3f4"
  diff-added: "#e2f6ec"
  diff-removed: "#ffebe7"
  accent-hover: "#004c50"
colors_dark:
  bg-canvas: "#07191c"
  bg-surface: "#10282b"
  bg-raised: "#1b3439"
  bg-hover: "#163335"
  bg-selected: "#143d3d"
  bg-track: "#335557"
  bg-inverse: "#002e32"
  bg-accent: "#65e6cb"
  bg-accent-soft: "#143d3d"
  bg-action: "#ffbf47"
  bg-action-destructive: "#c44b3d"
  bg-nav: "#002e32"
  bg-nav-hover: "#143d3d"
  bg-nav-selected: "#8cebd2"
  fg-default: "#f6fcf3"
  fg-soft: "#d6efeb"
  fg-muted: "#b4cdc8"
  fg-faint: "#7b9993"
  fg-on-accent: "#07191c"
  fg-on-inverse: "#ffffff"
  fg-on-action: "#332100"
  fg-on-action-destructive: "#ffffff"
  fg-on-nav: "#ffffff"
  fg-on-nav-link: "#65e6cb"
  fg-on-nav-muted: "#b4cdc8"
  fg-on-nav-selected: "#003532"
  border-default: "#25484b"
  border-strong: "#7b9993"
  border-action: "#b4792b"
  border-action-destructive: "#d16a5a"
  border-on-nav: "#7b9993"
  status-ok: "#94e6b4"
  status-ok-bg: "#103e32"
  status-warn: "#ffcf8a"
  status-warn-bg: "#462f16"
  status-fail: "#ffad9f"
  status-fail-bg: "#4f2526"
  status-running: "#8cebd2"
  status-running-bg: "#113d3c"
  status-queued: "#8cebd2"
  status-queued-bg: "#113d3c"
  status-retired: "#b4cdc8"
  status-retired-bg: "#1b3439"
  status-info: "#b4cdc8"
  status-info-bg: "#1b3439"
  diff-added: "#103e32"
  diff-removed: "#4f2526"
  accent-hover: "#8cebd2"
typography:
  sans: "'Space Grotesk', 'Space Grotesk Fallback', system-ui, sans-serif"
  mono: "'Space Grotesk', 'Space Grotesk Fallback', ui-monospace, monospace"
space:
  1: "4px"
  2: "8px"
  3: "12px"
  4: "16px"
  5: "20px"
  6: "24px"
  8: "32px"
  12: "48px"
  16: "64px"
radius:
  status: "6px"
  control: "8px"
  group: "12px"
  container: "16px"
  overlay: "16px"
  full: "9999px"
font_size:
  2xs: "11px"
  xs: "12px"
  sm: "13px"
  md: "14px"
  lg: "15px"
  xl: "18px"
  2xl: "24px"
font_weight:
  regular: "400"
  medium: "500"
  semibold: "600"
  bold: "700"
duration:
  fast: "120ms"
  base: "160ms"
  slow: "200ms"
row:
  table: "36px"
  quiet: "28px"
  narrow: "44px"
ease:
  glide: "cubic-bezier(0.22, 0.74, 0.3, 1)"
tracking:
  label: "0.01em"
---

# Orbit

Read [Foundations](https://design.m7kni.io/FOUNDATIONS.md) for the visual rules and
[Adoption](https://design.m7kni.io/docs/adoption.md) for setup. Use the generated values above through their semantic variables. Apply
`data-theme="dark"` on the root to switch every surface, including overlays.

## Layout

Eclipse gives consoles a Deep teal rail with visible sections, saved views and search.
Use `AppShell` around a full-width `ListPage`, a stable `DetailPage` or a narrow `SettingsPage`.
Keep one heading. Preserve the working set when returning from a record. Public sites and
docs use horizontal navigation. Studio pairs a portrait with a first-person introduction.

## Type and colour

Set Space Grotesk throughout. Use tabular figures for counts and sentence case for labels.
Use mint for the current destination, Marigold with its dark ink for the main action and
the teal accent for links on the workspace. Keep illustration inside a header. Use strong
borders for controls and lighter rules between ordinary rows.

## States and interaction

Give each `StatusWord` a symbol, a product label and a reason where needed. Keep the age
of evidence separate from a verdict. Put an opaque surface under a status on artwork.
Use Phosphor duotone with a 34% second shade and bold directional strokes. Give every
icon-only control an accessible name.

Use `duration-base` and `ease-glide` for moving the selected tab. Keep content readable
while it moves. Switch instantly under reduced motion. Show focus in both themes.
Start destructive confirmation on Cancel and restore focus on close.
