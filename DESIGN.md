---
name: 邻里地图 · 长辈版（Linli Map）
description: Senior-first spatial navigation, 3D satellite streetscape, and offline VR/AR utility built in crisp Operate mode.
colors:
  canvas-bg: "#f3f5f0"
  surface-primary: "#ffffff"
  surface-subtle: "#eef2eb"
  surface-hover: "#e7eee3"
  ink-primary: "#15271e"
  ink-secondary: "#31483b"
  ink-muted: "#4d6255"
  pine-accent: "#1b5d40"
  pine-accent-hover: "#144a32"
  pine-soft: "#e6f0e9"
  pine-border: "#bdd4c4"
  hairline: "#d8e0d4"
  hairline-strong: "#bcc8b8"
  focus-amber: "#b86814"
  danger-ink: "#9a2f22"
  danger-bg: "#fdf2f0"
  danger-border: "#e5bbb4"
  hud-dark: "rgba(14, 28, 21, 0.92)"
  cat-green: "#225e40"
  cat-orange: "#9a551f"
  cat-red: "#a23d36"
  cat-blue: "#265d8f"
  cat-teal: "#226660"
  cat-ochre: "#875d15"
typography:
  display:
    fontFamily: "\"Atkinson Hyperlegible Next\", \"Linli CJK\", \"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans CJK SC\", sans-serif"
    fontSize: "clamp(1.72rem, 2.35vw, 2.25rem)"
    fontWeight: 760
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "\"Atkinson Hyperlegible Next\", \"Linli CJK\", \"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans CJK SC\", sans-serif"
    fontSize: "clamp(1.22rem, 1.55vw, 1.48rem)"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.015em"
  title:
    fontFamily: "\"Atkinson Hyperlegible Next\", \"Linli CJK\", \"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans CJK SC\", sans-serif"
    fontSize: "1.08rem"
    fontWeight: 700
    lineHeight: 1.35
    letterSpacing: "0em"
  body:
    fontFamily: "\"Atkinson Hyperlegible Next\", \"Linli CJK\", \"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans CJK SC\", sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "0em"
  label:
    fontFamily: "\"Atkinson Hyperlegible Next\", \"Linli CJK\", \"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans CJK SC\", sans-serif"
    fontSize: "0.86rem"
    fontWeight: 660
    lineHeight: 1.3
    letterSpacing: "0em"
  cartographic-water:
    fontFamily: "\"STZhongsong\", \"SimSun\", serif"
    fontSize: "1.32rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "0.35em"
rounded:
  sm: "8px"
  control: "10px"
  card: "12px"
  surface: "16px"
  pill: "999px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "14px"
  lg: "18px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.pine-accent}"
    textColor: "{colors.surface-primary}"
    rounded: "{rounded.control}"
    padding: "8px 15px"
    height: "44px"
  button-primary-hover:
    backgroundColor: "{colors.pine-accent-hover}"
    textColor: "{colors.surface-primary}"
  button-secondary:
    backgroundColor: "{colors.surface-primary}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.control}"
    padding: "8px 15px"
    height: "44px"
  button-secondary-hover:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.ink-primary}"
  card-surface:
    backgroundColor: "{colors.surface-primary}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.surface}"
    padding: "20px"
  tile-category:
    backgroundColor: "#f6f8f4"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.card}"
    padding: "10px 4px"
---

# Design System: 邻里地图 · 长辈版（Linli Map）

## Overview

**Creative North Star: "The Neighborhood Wayfinding Desk"**

Linli Map is built in strict **Operate mode** for older adults and their families who need reliable everyday wayfinding—not marketing spectacle. The satellite map and first-person VR/AR streetscape always command the viewport; interface chrome recedes into a calm warm-stone paper canvas (`#f3f5f0`), pure crisp panels (`#ffffff`), `1px` architectural hairlines, and a single authoritative deep-pine accent (`#1b5d40`).

Every visual decision prioritizes instant legibility under outdoor glare, unmistakable click/tap hierarchy (`>= 44px` hit targets), and steady predictability across desktop (`1440px` / `1366px`), mobile (`390px` / `320px`), and Large Text mode (`html[data-large="true"]`, root `20px`). Decorative gradients, frosted-glass blur overlays, bouncing hover cards, and multi-layered box nesting are explicitly rejected.

**Key Characteristics:**
- Warm-stone ground (`#f3f5f0`) with flat crisp white panels (`#ffffff`) and hairline borders (`#d8e0d4`), reserving drop shadows strictly for map overlays and dialogs.
- Single deep-pine primary accent (`#1b5d40`) reserved for one dominant action per region (`VR 认路`, `一键回家`, `下载离线包`, `去这里`).
- Strictly concentric corner radii (`16px` surface -> `12px` card -> `10px` control -> `8px` thumbnail) and tabular numerals (`tabular-nums`) for all distances, file sizes, counts, and admin metrics.
- High-opacity solid dark-pine HUD (`rgba(14, 28, 21, 0.92)`) over WebGL 3D/VR/AR views for crisp contrast and zero GPU backdrop-blur overhead.

## Colors

The palette pairs warm botanical neutrals with high-contrast forest ink and a single deep-pine accent, guaranteeing `>= 4.5:1` contrast for all body text and `>= 7:1` for primary CTA text.

### Primary
- **Deep Pine** (`#1b5d40`, `--accent` / `--green`): Primary action fills (`VR 认路`, `一键回家`, primary modal buttons), active filter pills, active navigation text, and active toggle tracks.
- **Deep Pine Hover** (`#144a32`, `--accent-hover`): Hover and active state for primary buttons.
- **Soft Sage** (`#e6f0e9`, `--accent-soft`) & **Sage Border** (`#bdd4c4`, `--accent-border`): Active nav pills, offline-pack prompt strip, selected toggles, and ready status tags.

### Neutral
- **Warm Stone Canvas** (`#f3f5f0`, `--bg`): Global page canvas providing quiet figure-ground separation behind panels.
- **Crisp Paper Surface** (`#ffffff`, `--surface`): Main map card, sidebar panels, landmark cards, dialogs, and secondary buttons.
- **Subtle Utility Surface** (`#eef2eb`, `--surface-subtle`, `#fafbf9` toolbars): Map command/footer bars, dialog summary strips, table headers, and muted badges.
- **Forest Ink** (`#15271e`, `--ink`): Headings, primary labels, and strong values (`~15:1` contrast on white).
- **Secondary Ink** (`#31483b`, `--ink-secondary`): Button text, stat descriptions, and secondary headings.
- **Muted Moss** (`#4d6255`, `--muted`): Helper copy, captions, and secondary metadata (`~6.2:1` on white).
- **Hairline Border** (`#d8e0d4`, `--line`) & **Control Border** (`#bcc8b8`, `--line-strong`): Single-pixel dividers and interactive control borders.

### Semantic & Wayfinding Accents
- **Warm Amber Focus Ring** (`#b86814`, `--focus-ring`): `3px` keyboard `:focus-visible` ring across light and dark surfaces.
- **Alert Terracotta** (`#9a2f22`, `--danger` / `#fdf2f0`, `--danger-bg`): Destructive actions (`删除释放空间`, `注销账号`), error banners, and warning states.
- **Wayfinding Category Icon Tints** (icon badge only, inside unified neutral tiles): Park Green (`#225e40`), Market Orange (`#9a551f`), Hospital Red (`#a23d36`), Pharmacy Blue (`#265d8f`), Restroom Teal (`#226660`), Dining Ochre (`#875d15`).
- **Amap-3D Map & VR Semantic Pins**: Building (crisp paper/slate), Bus (`#125ca0`), Metro (`#881e60`), Compound (`#9b6d18`), Hospital (`#a82a22`), Gate (`#0f685e`).

### Named Rules
**The One Primary Voice Rule.** Never place two solid deep-pine primary buttons side by side in the same toolbar. On the map command bar, `VR 认路` owns the solid fill while `AR 实景`, `离线空间包`, and `全屏地图` remain crisp neutral secondary controls.

## Typography

**Display & Body Font:** `"Atkinson Hyperlegible Next", "Linli CJK", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif`

**Character:** Atkinson Hyperlegible Next maximizes character-shape distinction for aging eyes (`0/O`, `1/l/I`, distances, and house numbers), paired with clean CJK grotesque forms and restrained tracking (`-0.02em` minimum floor—never crushed negative letter spacing).

### Hierarchy
- **Display (`h1`)**: `760` weight, `clamp(1.72rem, 2.35vw, 2.25rem)`, `line-height: 1.2`, `letter-spacing: -0.02em`. Page header (`我的周边地图`).
- **Headline (`h2`)**: `700` weight, `clamp(1.22rem, 1.55vw, 1.48rem)`, `line-height: 1.3`, `letter-spacing: -0.015em`. Panel headings (`想去哪里？`, `认地标找路`, modal titles).
- **Title (`strong` in cards)**: `700` weight, `1.06–1.15rem`, `line-height: 1.35`. Landmark names, offline pack titles, primary list rows.
- **Body**: `400` weight, `1rem` (`16px` standard, `20px` in `data-large="true"`), `line-height: 1.55–1.65`. Descriptions and instructions.
- **Label & Controls**: `650–700` weight, `0.82–0.96rem`, `line-height: 1.3`, `letter-spacing: 0`. Buttons, filter pills, metadata captions.

### Named Rules
**The Tabular Numerals Rule.** Every distance (`1.4 公里`, `178 米`), map scale (`200 米`), file size (`8.5 MB`), building/road count (`28,255 栋`), route duration (`25 分钟`), and admin table numeric column MUST apply `font-variant-numeric: tabular-nums`.

## Layout

- **Container**: Centered `width: min(1440px, 100%)` with fluid horizontal padding `clamp(20px, 3.6vw, 56px)` (`18px` at `<= 800px`, `13px` at `<= 540px`, `9px` at `<= 360px`).
- **Primary Workspace Grid**: Two-column asymmetric desktop split `grid-template-columns: minmax(0, 2.25fr) minmax(304px, 1fr)` with `18px` gap, collapsing to a single column below `800px` where `一键回家` elevates above the category grid for thumb reach.
- **Above-the-Fold Discipline**: Compact `64px` topbar, single-row notice bar, and tightened `14–22px` heading margins keep the full 3D satellite stage, command row, and footer tools visible on `1366×768`.
- **Responsive Toolbars**:
  - Below `540px`, `.map-command-row` switches to a symmetric `2×N` CSS grid (`display: contents` on inner button groups) so `全屏地图` never orphans on a lone row.
  - `.map-foot` separates `.map-foot-tools` from `.map-ann-filters` so annotation filter pills never wrap awkwardly or clip at `390px` / `320px`.
- **Spacing Rhythm**: Tight within control groups (`4–8px`), medium inside cards (`12–14px`), generous between distinct workspace regions (`18–34px`).

## Elevation & Depth

This system uses **tonal surface contrast + `1px` hairlines** for all resting page layout, reserving true drop shadows strictly for elements floating over imagery or scrims.

### Shadow Vocabulary
- **Resting Surfaces** (`.map-card`, `.side-card`, `.landmark-card`, `.pack-card`): `box-shadow: none` with `1px solid #d8e0d4` over `#f3f5f0` canvas.
- **Floating Map Overlays** (`--shadow-float: 0 3px 12px rgba(15, 31, 22, 0.22)`): `.place-pin`, `.view-switch`, `.map-tools`, `.north-control` floating above satellite imagery.
- **Modal Dialogs** (`--shadow-dialog: 0 14px 36px rgba(14, 29, 21, 0.22)`): `<dialog>` and `.vr-photo-sheet` over dark scrim (`rgba(23, 45, 36, 0.64)`).
- **Immersive HUD Docks** (`--shadow-hud: 0 6px 20px rgba(0, 0, 0, 0.38)`): `.vr-status-pill`, `.vr-controls-dock`, `.ar-bottom-dock`, `.vr-photo-card`.

### Named Rules
**The No-Blur HUD Rule.** Never use `backdrop-filter: blur(...)` over live WebGL/Cesium/Three.js canvases. Solid high-opacity dark-pine surfaces (`rgba(14, 28, 21, 0.92)`) with `1px solid rgba(255, 255, 255, 0.18)` yield higher text legibility and smoother GPU frame pacing.

## Shapes

All corner radii follow a strict **concentric nested radius scale** (`r_inner = r_outer - padding`) with `border` and `border-radius` declared on the same box:

- **Outer Surfaces** (`--r-surface: 16px`): `.map-card`, `.side-card`, `.home-card`, `<dialog>`, `.vr-controls-dock`.
- **Nested Cards** (`--r-card: 12px`): `.category`, `.landmark-card`, `.pack-card`, `.announce-bar`, `.offline-banner`, `.metric-card`, `.admin-table-wrap`.
- **Interactive Controls** (`--r-control: 10px`): `.primary`, `.secondary`, `.map-expand`, `.immersive-entry button`, inputs, nav tabs, `.category-icon`.
- **Thumbnails & Compact Chips** (`--r-sm: 8px`): `.landmark-card > img`, `.pack-thumb`, `.view-switch button`, `.vr-photo-card img`.
- **True Pills** (`--r-pill: 999px`): Filter chips (`.map-ann-filters button`, `.vr-filter-bar button`), status badges (`.range-badge`, `.pack-ready-tag`), and toggle tracks.

## Components

- **Buttons (`.primary`, `.secondary`, `.text-btn`, `.danger-btn`)**: Minimum height `44px`, `border-radius: 10px`, crisp `140ms cubic-bezier(0.2, 0, 0, 1)` transitions on `background-color`, `border-color`, `color`, and `opacity` only—no hover vertical jump or scale bounce.
- **Category Tiles (`.category`)**: Unified calm `#f6f8f4` surface with `#dfe6dc` border; color lives inside the `44×44px` `.category-icon` badge so senior icon recognition stays effortless without turning the sidebar into a pastel grid.
- **Map Pins (`.place-pin`)**: Culled offscreen/overlapping pins switch to `display: none` + `aria-hidden="true"` via a 3-phase read/write projection pass, avoiding both layout thrashing and hidden-text accessibility bloat. Exclusion zones guard all 4 HUD corners (`.sat-badge`, `.north-control`, `.map-tools`, full-width `.view-switch`).
- **Offline Space Pack Cards (`.pack-card`)**: Single-surface layout with `92×92px` preview thumbnail, inline `当前区域` tag for the active pack, comma-formatted `tabular-nums` stats, single-line muted attribution, and GPU-composited `scaleX()` progress bar.
- **Admin Console Tables (`.admin-table`)**: Merged primary/secondary business columns per《Refactoring UI》, right-aligned `.num-col` with `tabular-nums`, human-readable Chinese action labels, and zero raw internal asset/DB IDs.
- **Browser Surfaces**: Themed `::selection` (`#cfe6d8`), `caret-color` (`#1b5d40`), `text-underline-offset: 3px`, subtle thin scrollbars, and full `prefers-reduced-motion` support.

## Do's and Don'ts

- **Do** keep every interactive target `>= 44px` and test both `320px` and `390px` with `大字模式` toggled on for zero horizontal overflow.
- **Do** preserve `1px` full borders and soft surface tints for callouts (`.recognition-clue`, `.vr-photo-sheet p`) instead of left accent stripes.
- **Do** merge related columns and hide internal IDs in admin tables and pack cards.
- **Don't** add `linear-gradient` / `repeating-radial-gradient` atmospheric fills, `backdrop-filter: blur(...)` glassmorphism over WebGL, or oversized shadows (`> 40px` blur).
- **Don't** use `letter-spacing` tighter than `-0.04em` on Chinese headings or `transform: translateY(...)` / `scale(...)` hover jumps on cards.
- **Don't** introduce a second competing primary solid button inside `.map-command-row` or flatten all buttons to equal visual weight.
