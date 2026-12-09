# OpenIDEA Mobile Companion

Zero-account, direct-SSH Tauri 2 Mobile companion for OpenIDEA (#9024).

## Architecture

- **Rust Core (`crates/ide-mobile` + `mobile/src-tauri`)**: Connects directly to `openidea-server --mobile-hub` over SSH via `crates/ide-ssh` (`russh`), deploys hardware-backed Ed25519 keys via 1-scan QR pairing (`openidea-server --pair-mobile` or desktop **Tools › Pair Mobile Device…**), and requires no OpenIDEA account or relay server.
- **UI (`mobile/src`)**: React 19 + TypeScript styled with OpenIDEA's shared `src/styles/tokens.css` (Islands Light default & Islands Dark), supporting:
  - Cross-machine urgency-sorted **Inbox** (`Needs Input` → `Ready` → `Running` → `Idle`)
  - **Projects** tree (`project_name → Agent / Terminal / Editor`) + **Open Project** sheet
  - Structured **Agent** tasks with 1-tap permission approvals, worktree diff links, and Compose sheet
  - Passive non-resizing **Terminal** (`Desktop 142×40`) with customizable floating keybar
  - **Editor** tabs with `Code / Diff` review and **Quick Edit** + Save / Discard
  - Adaptive **≥ 768px Split View** for iPad and unfolded foldables
  - Pull-down **Search Everywhere** and first-launch **Demo Mode**

## Commands

```bash
pnpm mobile:dev     # Run mobile frontend preview at http://localhost:1430
pnpm mobile:build   # Typecheck and bundle mobile/dist
pnpm mobile:test    # Run mobile Vitest test suite
```
