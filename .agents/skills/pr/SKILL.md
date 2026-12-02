---
name: pr
description: Prepare and open an OpenIDEA pull request that a maintainer can accept from its description — scope check, the checks CI runs, evidence chosen by the kind of change, UX consistency review, and a filled-in template. Use before opening or updating a PR ("提 pr", "open a PR", "写 PR 描述", "准备验收证据").
---

# Open a pull request with evidence

A reviewer should be able to accept the PR from its description: what changed, why, and proof
that it works and didn't break its neighbours. Evidence is the part people skip; it is required.

## 1. Scope

- One problem per PR. If the description needs more than 2–4 sentences, split it.
- `Closes #<n>` when it resolves an issue. Read the issue's comments first: a maintainer may
  already have decided how it should behave.
- The diff contains only what the problem needs: no drive-by refactors, formatting of untouched
  files, generated files you didn't need to regenerate, or local IDE state (`.openidea/`).
- A product decision you can't make (layout or navigation restructure, a changed default, an
  unclear expected behaviour) → ask in the issue, label `needs-decision`, stop.
- Title in Conventional Commits, written as the commit you want on `main`:
  `fix(editor): keep the caret visible after folding`. It describes the change, not the
  process; no references to screenshots, other products or "parity".

## 2. Checks

Run what CI runs for the parts you touched (`AGENTS.md` § Before opening a PR). Run long checks
one at a time. Paste the command and its result line (`test result: ok. 412 passed`,
`Tests  87 passed`), not "tests pass".

Easy to miss:

| You touched                                                     | Also run                                                                             |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Any `.ts`/`.tsx`, including tests                               | `pnpm typecheck`                                                                     |
| A feature's UI                                                  | every spec under `e2e/` whose name contains the feature                              |
| New regex in frontend code                                      | `pnpm vitest run src/platform/webkitCompatibility.test.ts`                           |
| Text catalog keys                                               | `pnpm vitest run src/platform/locales/textCatalog.test.ts src/platform/i18n.test.ts` |
| `tokens.css`                                                    | `pnpm gen:theme-docs`, then the full `pnpm test`                                     |
| Moved or removed exports                                        | `pnpm knip`                                                                          |
| A `pub fn` signature                                            | `cargo test -p <crate>` (all targets), or workspace clippy                           |
| A new crate dependency, or imports in files the smoke runs load | `pnpm vitest run scripts/smoke-paths.test.ts`                                        |
| IPC types                                                       | `pnpm gen:bindings`, commit `src/bindings.ts`                                        |
| `wit/` or the plugin SDK                                        | `plugins/build.sh`, commit the rebuilt `dist/`                                       |

## 3. Evidence

Pick every row that applies. Evidence must come from the final commit of the branch; re-take it
after review changes that affect it.

| Change                                                             | Evidence                                                                                                                                                                                                         |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bug fix                                                            | A test that fails on `main` and passes on the branch (name it), or exact steps from a fresh start with the before/after result                                                                                   |
| Visible UI                                                         | `before.png` / `after.png` at the same state and window size. Every theme the change touches (at least Islands Light and Islands Dark when colours, borders or icons change). The narrow case when width matters |
| Interaction: multi-step, drag and drop, keyboard, focus, animation | A short recording (GIF/MP4), or numbered screenshots of each step                                                                                                                                                |
| Keyboard shortcut or action                                        | Where it appears (Find Action, menu, keymap settings) and that it doesn't clash in the default keymaps                                                                                                           |
| Code intelligence / language support                               | Which `fixtures/` project, `cargo test -p ide-host --test language_smoke -- --ignored --exact <language>` output; for Java, `pnpm eval --only <id>` numbers before/after                                         |
| Run / debug                                                        | `pnpm smoke smoke/run.test.ts -t <language>` or `smoke/debug.test.ts`, plus a screenshot of the Run/Debug tool window                                                                                            |
| Performance                                                        | Before/after numbers on the same machine and build type (`pnpm perf`, `pnpm perf:rust`, or the exact measurement), and evidence the results are identical: a fast path must return the same results or fall back |
| Windows / Linux only                                               | The platform's CI job, and a screenshot or log from a real machine. Say plainly if you couldn't run it on that platform                                                                                          |
| Backend / IPC                                                      | Test output; logs for behaviour tests can't reach                                                                                                                                                                |
| Remote development / containers / WSL                              | The flow against a real `openidea-server` host or container, with a screenshot or log                                                                                                                            |
| Plugin API / `wit/`                                                | A sample plugin exercising the change, and the rebuilt `dist/`                                                                                                                                                   |
| Settings / persisted data / migrations                             | Start from data written by the previous release and show it still loads and behaves the same                                                                                                                     |
| Security fix                                                       | A test for the attack case. Describe the class of problem only; follow `SECURITY.md` for anything not yet public                                                                                                 |
| Copy, docs, pure refactor                                          | The commands run, and "No visible change" / "no behaviour change" stated                                                                                                                                         |

Also state what else the change could affect (other languages, platforms, entry points such as
menu / context menu / shortcut, other themes) and how you checked each.

How to capture:

- Use the `verify` skill to drive the app and take screenshots. Before: on `main` (or with the
  fix reverted). After: on the branch, same state and window size.
- Crop to the relevant area when the window is large, but keep enough context to locate it.
- Drag screenshots and recordings into the PR description on GitHub. Never commit them.
- No real credentials, tokens, private repository names or personal paths in screenshots or logs.

## 4. UX consistency

For any change users can see, review it against `DESIGN.md`, `PRODUCT.md` and
`docs/en/contribute/guidelines/ui.mdx` before taking the "after" screenshots:

- Tokens only; spacing on the `--space-*` scale; icons from `src/ui/icons.tsx`; no emoji.
- Built from `src/ui/` primitives and workbench contributions; it looks like its neighbours
  (same row height, font size, padding, hover/selection, empty state) rather than new.
- Same action, same name, place and shortcut as elsewhere in the IDE.
- Keyboard reachable, visible focus, focus returns sensibly; `aria-label` on icon buttons.
- Every new string in `en.json` and `zh.json`; long translations don't break the layout.
- Light and dark, default and narrow widths all look right.
- The Impeccable design skills can help critique and polish; they read `DESIGN.md`,
  `PRODUCT.md` and `.impeccable/`.

A layout or navigation restructure needs a maintainer decision first (§ 1).

## 5. Description

Fill in `.github/pull_request_template.md`; keep it short and plain:

```markdown
Closes #123

## What and why

<The change a user notices, and the root cause. 2–4 sentences.>

## How it was verified

- [x] Bug fix: `pnpm vitest run src/features/editor/folding.test.ts` — the new
      `keeps caret visible after fold` fails on main, passes here (12 passed)
- [x] Visible UI: before / after (Islands Light, Islands Dark)
      <screenshots>
- `pnpm typecheck`, `pnpm lint`, `pnpm e2e e2e/editor-folding.spec.ts` — all pass
- Also affected: folding from the gutter and from ⌘- — both checked in the app

## Review focus

<Optional.>
```

The `PR check` workflow labels the PR `needs-info` when **How it was verified** is empty, or when
the PR changes UI files and the section has no screenshot or recording and doesn't say
"No visible change".

## 6. Before you push

- Re-read the diff as the reviewer: anything unrelated, debug output, commented-out code,
  leftover TODOs?
- Rebased on current `main`; checks re-run if the rebase changed anything they cover.
- Open as draft while evidence is missing; mark ready once it's in.
