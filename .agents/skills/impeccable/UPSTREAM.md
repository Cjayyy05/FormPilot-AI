# Impeccable — Upstream Provenance & SelfHeal Instructions-Only Policy

- **Upstream repository:** `https://github.com/pbakaus/impeccable`
- **Pinned release tag:** `skill-v4.11.1` (published `2026-11-26T01:59:33Z`)
- **Pinned commit SHA:** `2fc5e1459efbbf06d92c7306517c286bf12490cf`
- **Source path:** `.agents/skills/impeccable/` (`SKILL.md` and `reference/**/*.md`), plus repository-root `LICENSE` and `NOTICE.md`
- **Upstream license:** Apache License 2.0 (`LICENSE`); third-party attributions preserved in `NOTICE.md` (`reference/ios.md` and `reference/android.md` derived from `ehmo/platform-design-skills`, MIT).
- **Integrity verification:** All 53 vendored upstream files were downloaded verbatim from commit `2fc5e1459efbbf06d92c7306517c286bf12490cf` and verified against upstream Git blob SHA-1 digests (`0` mismatches).

## Excluded Components

This repository intentionally vendors **Markdown instructions and license files only**. The following upstream components are excluded and must not be installed or executed:

- Native Rust binaries (`crates/*`, `engine-v0.1.31`, `@impeccable/cli-*`)
- Executable launcher scripts (`scripts/impeccable`, `scripts/impeccable.cmd`) and Node CLI shim (`cli/bin/cli.js`, `npx impeccable`)
- Automated agent lifecycle hooks (`.agents/hooks.json`, `PostToolUse` / `Stop` hooks)
- Browser injection scripts (`scripts/live-browser*.js`, `scripts/modern-screenshot.umd.js`)
- Subagent TOML/YAML definitions (`agents/*.toml`, `agents/openai.yaml`)
- Any npm dependencies or global user-home configurations (`~/.impeccable`, `~/.codex`, `~/.claude`, `~/.gemini`, `~/.agents`)

## Mandatory Instructions-Only Overrides (Codex & Antigravity)

Upstream `SKILL.md` and `reference/*.md` files are kept verbatim for clean provenance and Apache-2.0 §4 compliance. Whenever an upstream instruction references excluded executable tooling, **this policy overrides it**:

1. **Context loading (`scripts/impeccable context`):** Do not invoke the launcher. Use the documented **Launcher unavailable** fallback in `SKILL.md`—read existing `PRODUCT.md` and `DESIGN.md` directly (without inventing missing context), load the requested command reference, and read `reference/craft-floor.md` immediately before any UI edit.
2. **Design review (`critique` / `audit`):** Do not invoke `scripts/impeccable detect`, `critique-storage`, or `shot`. Apply `reference/critique.md`, `reference/critique-rubric.md`, and `reference/audit.md` manually, explicitly noting manual/degraded Assessment B where automated detector output is absent. Use authorized local browser inspection when visual verification is needed.
3. **Excluded commands:** Treat `hooks`, `live`, `generate`, `pin`/`unpin`, `doctor`, and `foundations` automated scanner commands as unavailable in instructions-only mode. Do not run `npx impeccable`, `bun`, or write global/project hook files.
4. **Project boundaries:** All UI work remains bound by SelfHeal's `AGENTS.md`, `.collaboration/RULES.md`, Phase 3/4 backend safety contracts, and the owner's authorized Gemini API spending limit.
