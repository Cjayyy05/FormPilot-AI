---
name: FormPilot — Compact Soft-Surface Workflow Workspace
description: Compact design system for supplier invoices, IT asset registration, exact approvals and verified executions.
colors:
  bg-dark: "#131416"
  bg-rail-dark: "#17191C"
  surface-dark: "#1C1E22"
  surface-elevated-dark: "#24272D"
  surface-hover-dark: "#2B2F37"
  code-bg-dark: "#16181B"
  text-dark: "#ECEEF2"
  text-secondary-dark: "#A7AFBC"
  text-muted-dark: "#868F9E"
  accent-dark: "#3B5BDB"
  accent-hover-dark: "#4C6EF5"
  accent-text-dark: "#84A3FF"
  success-dark: "#34D399"
  warning-dark: "#FBBF24"
  danger-dark: "#F87171"
  info-dark: "#60A5FA"
  ai-dark: "#B794F6"
  bg-light: "#F4F5F7"
  bg-rail-light: "#ECEEF2"
  surface-light: "#FAFBFD"
  surface-elevated-light: "#ECEFF4"
  surface-hover-light: "#E3E7EE"
  code-bg-light: "#EEF0F4"
  text-light: "#14161B"
  text-secondary-light: "#49515E"
  text-muted-light: "#5D6675"
  accent-light: "#2B4ACB"
  accent-hover-light: "#213CB0"
  success-light: "#047857"
  warning-light: "#9A4A06"
  danger-light: "#C81E1E"
  info-light: "#1D4ED8"
  ai-light: "#6D28D9"
typography:
  sans: "'Geist Variable', 'Geist', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
  mono: "'Geist Mono Variable', 'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
spacing:
  card-padding: "12px–16px"
  section-gap: "16px"
  metric-gap: "12px"
  content-margin: "24px"
  radius-card: "10px"
  radius-control: "7px"
  radius-badge: "6px"
---

# FormPilot Design System

## Visual Language

FormPilot uses a compact, soft-surface visual language inspired by Linear and Vercel, built around **Neutral Charcoal** (dark default) and **Soft Alabaster** (light mode). Visual hierarchy relies on subtle tonal surface steps, restrained typography, and clear alignment rather than heavy borders, decorative icons, or nested card boxes.

- **Brand identity:** Plain text `FormPilot` wordmark in `Geist Variable` (`650` weight, `-0.03em` tracking). No logo container, no generic AI/robot/shield/checkmark brand graphics, and no redundant subtitles.
- **Fonts:** Locally bundled offline-safe `Geist Variable` and `Geist Mono Variable` WOFF2 assets (`app/src/fonts/`, SIL OFL 1.1) loaded via `@font-face` in `app/src/fonts.css` with zero external font requests and full `Content-Security-Policy: default-src 'self'` compatibility.
- **Theme persistence:** Light/dark toggle in the sidebar footer persists to `localStorage` (`formpilot-theme`) with dark mode (`#131416` canvas, `#17191C` sidebar, `#1C1E22` surface, `#24272D` elevated) as default.

## Semantic Roles

Each workflow concept uses one consistent hue paired with explicit text labels (never color alone, zero floating green dots):

| Role | Dark | Light | Used For |
|---|---|---|---|
| **Accent** | `#3B5BDB` / `#84A3FF` | `#2B4ACB` | Primary actions, links, active nav icons, keyboard focus rings |
| **Success** | `#34D399` on 13% tint | `#047857` on `#E5F6EE` | Posted & verified records, canonical draft verified, active verified mappings |
| **AI Recovery** | `#B794F6` on 14% tint | `#6D28D9` on `#F0ECFD` | Live Gemini recovery requests, validated AI field/modal recoveries |
| **Reuse / Active** | `#60A5FA` on 13% tint | `#1D4ED8` on `#E9F0FE` | Verified mapping reuse (`0` AI calls), active extraction/automation steps |
| **Attention** | `#FBBF24` on 13% tint | `#9A4A06` on `#FCF1DC` | Awaiting employee approval, safe ambiguity escalation, quarantined stale mappings |
| **Danger** | `#F87171` on 14% tint | `#C81E1E` on `#FCEAEA` | Submission outcome unconfirmed, errors, validation failures |

## Compact Layout & Scale (100% Browser Zoom)

Stage 5G uses the existing form controls, surface cards and status vocabulary for the workflow selector and the six-field asset review. The executions table identifies workflow version, target and input source. Asset approvals show the exact unassigned record before Save.

- **Root & Typography Scale (`html: 16px`, `body: 14px`):** Base copy `14px`, secondary/metadata `12.5–13px`, sidebar navigation `14px` with `18px` uniform icons, page headings `24px`, section headings `15.5px`, metric values `28px`, tabular numerals throughout.
- **Sidebar (`236px`) & Topbar (`54px`):** Four primary workflow destinations (`Overview`, `New invoice`, `Executions`, `Mappings`) with plain-text `18px` `FormPilot` wordmark, separated from a compact system footer (`Target ERP: Simulated ERP`, `Adviser`, `Test portal: ERP records`, `Local simulation`, theme toggle). The topbar includes an accessible `Demo mode` switch (OFF by default, locked while an execution is active) that separates normal business operation (`Standard invoice entry` + `AI-assisted`) from the 9 simulated ERP test layouts and conventional/AI mode selectors. Collapses cleanly into an Escape-dismissible drawer at `≤ 1024px` so FormPilot stays comfortable side-by-side with the headed Chromium ERP window.
- **Fluid Desktop Canvas:** Overview metrics, execution tables, and mapping tables expand fluidly across the available desktop workspace (`1920×1080`, `1536×864`, `1366×768`) with consistent `24px` horizontal margins aligned to the topbar; standalone single-column forms remain constrained (`max-width: 820px`) for comfortable measure.
- **Custom PDF Upload Zone (`app/src/ui/PdfUploadZone.tsx`):** Compact drag-and-drop + browse-files dropzone with inline PDF validation, selected filename and formatted file size, Replace/Remove actions, loading feedback, and an accessible hidden `#pdf` input preserving existing Playwright/keyboard compatibility.
- **Spacing & Functional Boundaries:** Card padding `12–16px`, section gap `16px`, metric gap `12px`, standard button height `36–38px`, corner radii `10px`. Container cards remain borderless (except subtle semantic outlines on active approval confirmation and safety callouts); form inputs, selects, and keyboard `:focus-visible` states maintain crisp high-contrast boundaries.
- **Progressive Disclosure:** Approval and verified-record cards appear first above the fold; invoice field editing during approval and raw JSON event payloads remain collapsed behind clean `<details>` disclosures until inspected.

## Impeccable Skill Governance (Instructions-Only)

`.agents/skills/impeccable/` is copied verbatim (`54` files, `0` SHA-256 mismatches) from the project-local instructions-only vendoring of `pbakaus/impeccable` `skill-v4.11.1` (`2fc5e1459efbbf06d92c7306517c286bf12490cf`, Apache-2.0). It contains Markdown instructions and license files only—zero binaries, zero executable scripts, and zero lifecycle hooks. Design critiques and audits apply the reference playbooks manually alongside real Playwright rendered screenshot inspection.
