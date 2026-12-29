# Scoped Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let any supported quick fix, analyzer fix, naming rename or local opt-in fix run across the current file, folder, project or .NET solution as one undoable action.

**Architecture:** The frontend adds scoped choices to eligible Intentions entries and runs a backend LSP scoped-fix command for generic LSP fixes; that engine scans matching diagnostics/code actions, replays them inside a new single-undo `Documents` workspace-edit transaction, and returns a rename checklist for naming fixes. A small frontend API lets local inspection providers opt in by returning a plan/workspace edit; solution scope comes from a platform provider registered by the .NET/Unity features.

**Tech Stack:** Rust (`ide-workspace`, `ide-host`, `ide-lsp`, Tauri commands + specta bindings), TypeScript/React/CodeMirror (`src/editor/lsp`, `src/platform`, `src/features/analysis`, `src/features/dotnet`), Vitest + Rust integration tests with a fake Node LSP server.

**Spec:** `docs/superpowers/specs/2026-12-29-scoped-fixes-design.md`

## Global Constraints

- IPC coordinates: 0-based lines, UTF-16 columns/offsets.
- Every command returns `IdeResult<T>`; declare once with `#[command(trust = trusted_file)]` in its module's `domain!` list and regenerate `src/bindings.ts` (`pnpm gen:bindings`).
- Do not block the async worker or UI thread with file IO: use existing `blocking` for `Documents` operations.
- Frontend features must not import each other; cross-feature scope/solution data goes through `src/platform/` or `src/workbench/contributions`.
- All new user-visible strings go into both `src/platform/locales/text/en.json` and `zh.json`.
- Styling from `src/ui/` primitives and tokens only; reusable `MenuList`/`Dialog`/`Checkbox`/`Task` APIs.
- Generic LSP scoped fixes require a non-empty diagnostic code and a matched code action title (exact or trigger-symbol template); never guess ambiguous candidates.
- One scoped run applies all changes in one `WorkspaceEditApplied` undo record; cancel/error rolls the whole group back.

## Review Focus

- A server returns two quick fixes for the same diagnostic: the engine must skip ambiguous candidates, not apply the first.
- A second fix in the same file is computed after the first edit shifts lines; no stale ranges and no extra undo records.
- Cancel or a failing edit midway through scope leaves every file and open editor at its pre-run text.
- Naming fix candidates include symbols in files closed in tabs; applying the checklist renaming all references across the solution.
- Solution scope with multiple solutions and no selection hides Solution rather than choosing one; the active file's containing solution wins when unambiguous.

---

### Task 1: Single-undo workspace-edit transaction

**Files:**

- Modify: `crates/ide-workspace/src/documents/workspace_edit.rs`
- Test: the existing `#[cfg(test)] mod tests` in that file

**Interfaces:**

- Produces:
  - `#[derive(Clone)] pub struct WorkspaceEditTransaction` (Send + Sync; owns/links its staged record)
  - `Documents::begin_workspace_edit_transaction(&self) -> WorkspaceEditTransaction`
  - `Documents::apply_workspace_edit_in_transaction(&self, tx: &WorkspaceEditTransaction, edit: &WorkspaceEdit) -> IdeResult<()>`
  - `Documents::commit_workspace_edit_transaction(&self, tx: &WorkspaceEditTransaction) -> IdeResult<Option<u32>>`
  - `Documents::rollback_workspace_edit_transaction(&self, tx: &WorkspaceEditTransaction) -> IdeResult<()>`

- [ ] **Step 1: Write failing tests** in `workspace_edit.rs`:
  - `transaction_applies_two_edits_as_one_undo_record`: two open files; apply one edit each in a transaction; commit returns one id; one `WorkspaceEditApplied` event; `undo_workspace_edit(id)` restores both before-texts and open document texts.
  - `transaction_edits_the_same_file_twice_and_undoes_to_the_original`: two sequential edits of one file (second ranges in the state after the first); commit has one record; undo restores the original.
  - `transaction_rolls_back_when_aborted_after_an_edit`: apply one edit to a file, do not commit, rollback; file and open doc return to pre-edit text; no undo record was added.
  - `transaction_does_not_commit_a_failed_second_edit`: first edit valid, second edit has a stale precondition/version; apply returns error; rollback restores first file; no record.

- [ ] **Step 2: Run tests and confirm they fail**

Run: `cargo test -p ide-workspace transaction_ -- --nocapture`
Expected: compile error for the missing transaction methods.

- [ ] **Step 3: Implement transaction**
  - Reuse `Record`, `backup`, `preflight`, `apply_sequence`, `recover` and existing preconditions/rollback logic.
  - Do not create an undo record or emit `WorkspaceEditApplied` until commit. Capture the original state of each path/open document lazily before its first mutation in the transaction; subsequent edits of the same path keep the original snapshot.
  - On any apply error or explicit rollback, restore all touched paths/documents to the transaction's original snapshots and invalidate caches as `recover` does.
  - Commit computes after-state/writes for all touched roots, pushes one history record with the next id, emits one `WorkspaceEditApplied`, and clears the transaction.

- [ ] **Step 4: Run tests**

Run: `cargo test -p ide-workspace transaction_ -- --nocapture`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add crates/ide-workspace/src/documents/workspace_edit.rs
git commit -m "feat(workspace): group workspace edits into one undo record"
```

---

### Task 2: Backend scoped-fix engine and commands

**Files:**

- Create: `crates/ide-host/src/ops/scoped_fix.rs`
- Modify: `crates/ide-host/src/ops/mod.rs` (module, domain registration)
- Modify: `crates/ide-host/src/ops/analysis.rs` (make `files_in_scope` `pub(crate)` or reuse)
- Modify: `crates/ide-host/src/ops/lsp.rs` (extract shared backend rename computation from `lsp_rename`)
- Test: unit tests in `scoped_fix.rs` and `crates/ide-host/tests/integration/scoped_fix.rs` (+ add `mod scoped_fix;` to `tests/integration/main.rs`)

**Interfaces:**

- Types (deriving `Serialize, Deserialize, Type`):
  - `ScopedFixScope { File { path: IpcPath }, Folder { path: IpcPath }, Project, Directories { paths: Vec<IpcPath> } }`
  - `ScopedFixProgress { done: u32, total: u32, path: Option<IpcPath> }`
  - `ScopedRenameCandidate { path: IpcPath, range: Range, old_name: String, new_name: String, label: String }`
  - `ScopedFixOutcome` tagged `type`: `Applied { fixed: u32, skipped: u32, files_changed: u32 }` | `Rename { candidates: Vec<ScopedRenameCandidate>, skipped: u32 }`
- Commands in `scoped_fix` domain:
  - `lsp_scoped_fix(host, window, request, doc: DocId, diagnostic: Diagnostic, action: CodeAction, scope: ScopedFixScope, on_progress: Channel<ScopedFixProgress>) -> IdeResult<ScopedFixOutcome>`
  - `lsp_scoped_fix_renames(host, window, request, candidates: Vec<ScopedRenameCandidate>, on_progress: Channel<ScopedFixProgress>) -> IdeResult<ScopedFixOutcome>` (returns `Applied`)
- Pure helpers (unit-tested):
  - `same_rule(a: &Diagnostic, b: &Diagnostic) -> bool` compares non-empty `code` plus `source`/`server`.
  - `title_matches(trigger_title: &str, trigger_text: &str, candidate_title: &str, candidate_text: &str) -> bool` exact, then replacing trigger_text in trigger_title with candidate_text.
  - `identifier_replacement(edit: &WorkspaceEdit, path: &Path, range: Range, old_text: &str) -> Option<String>` returns a valid identifier replacement overlapping the diagnostic range when the action edit is rename-shaped.
  - `is_rename_fix(title, diagnostic_message, edit, path, range, old_text) -> bool`: naming/rename keywords in title/message + identifier replacement.
- Shared rename:
  - `crates/ide-host/src/ops/lsp.rs` exposes `pub(super) async fn scoped_rename_edit(host, window, doc, pos, new_name, cancel) -> IdeResult<Renamed>` containing the policy/prepare/rename/mentions core extracted from `lsp_rename`.

- [ ] **Step 1: Write pure unit tests first** in `scoped_fix.rs` for matching (`same_rule`, title template with old/new symbol names), identifier extraction (accepts `m_old -> m_new`, rejects keywords/non-identifier/replacements outside range), and rename classification (accepts "Fix name violation: m_old", rejects ordinary "Use var").
- [ ] **Step 2: Run them and confirm failure** (`cargo test -p ide-host scoped_fix --lib`).
- [ ] **Step 3: Implement commands/engine**
  - Resolve scope files with `files_in_scope` (Project / File / Folder / Directories merged and deduped) filtered by `project.lsp.serves_path`; sort; create `InspectOptions::default()`.
  - Validate trigger `diagnostic.code` is non-empty; resolve trigger action on `doc` if needed.
  - `Resolve rename mode`: when `is_rename_fix` is true, scan scope files (open through shared documents, fresh `document_diagnostics`, match rule, query `code_actions` at each diagnostic, filter by action server / enabled / no command / title match, resolve edit, extract identifier replacement) and return `ScopedFixOutcome::Rename` with candidates sorted by path/range and skipped count. Do not apply.
  - Direct mode: begin transaction; for each target file open it (remember whether it was already open), loop fresh diagnostics matching rule; pick one candidate with a matched action edit; on no matched candidate mark its key skipped and continue; apply edit through transaction via `blocking`; re-read diagnostics after each edit; cap per-file iterations at 100 / skipped keys so progress always terminates; close files opened by the run; on cancel/error rollback transaction and return error/cancel; on success commit; send progress events as files finish.
  - `lsp_scoped_fix_renames`: open each candidate file/doc, call `scoped_rename_edit` at candidate range start with `new_name`, apply returned edit inside one transaction (skip candidates whose current text no longer matches `old_name`), progress, rollback on error/cancel, commit once.
  - Add commands to `ide_command::domain!(scoped_fix: ...)` and `ops/mod.rs` domains list.
- [ ] **Step 4: Write integration test `crates/ide-host/tests/integration/scoped_fix.rs`** using a fake Node LSP server like `light_edit_trust.rs`:
  - Setup temp project + `.html` files + fake server configured via `languageServers.vscode-html-language-server.command`; server advertises `diagnosticProvider`, `codeActionProvider` resolve, publishes one rule diagnostic per file, returns fix actions; for a second test returns two ambiguous actions and asserts skipped; for rename test returns a naming diagnostic/action plus `prepareRename`/`rename` edits across two files.
  - Test direct file scope fixes both occurrences in one file, returns `Applied`, one `WorkspaceEditApplied` event; undo restores text.
  - Test project scope fixes files across directories and cancel/rollback leaves files unchanged (cancel during second file via request cancellation or a failing edit).
  - Test ambiguous action skipped and reports skipped count.
  - Test rename mode returns candidates (not applied), then `lsp_scoped_fix_renames` with both candidates renames declarations + references in both files and one undo restores both.
- [ ] **Step 5: Run**

Run: `cargo test -p ide-host scoped_fix -- --nocapture`
Expected: PASS (unit + integration).

- [ ] **Step 6: Regenerate bindings**

Run: `pnpm gen:bindings`
Expected: `src/bindings.ts` adds `lspScopedFix`, `lspScopedFixRenames`, types.

- [ ] **Step 7: Commit**

```bash
git add crates/ide-host/src/ops/scoped_fix.rs crates/ide-host/src/ops/mod.rs crates/ide-host/src/ops/analysis.rs crates/ide-host/src/ops/lsp.rs crates/ide-host/tests/integration/scoped_fix.rs crates/ide-host/tests/integration/main.rs src/bindings.ts
git commit -m "feat(lsp): apply a chosen fix across a scope"
```

---

### Task 3: Platform scope types, solution provider and local adapter contract

**Files:**

- Create: `src/platform/scopedFix.ts`
- Modify: `src/editor/api.ts` (`ContributedIntention.scopedFix`, local provider types)
- Modify: `src/features/dotnet/index.ts` (register solution scope provider) and add `src/features/dotnet/solutionScope.ts`
- Modify: `src/features/unity/index.ts` if needed for Unity solution provider (or expose Unity solutions alongside dotnet provider)
- Tests: `src/platform/scopedFix.test.ts`, `src/features/dotnet/solutionScope.test.ts`

**Interfaces:**

- `src/platform/scopedFix.ts`:
  - `export type FixScopeKind = "file" | "folder" | "project" | "solution";`
  - `export interface ActiveSolutionScope { path: string; roots: string[] }`
  - `export function registerSolutionScopeProvider(p: () => ActiveSolutionScope | null): () => void`
  - `export function activeSolutionScope(): ActiveSolutionScope | null`
  - `export interface ScopedFixTrigger { path: string; from: number; to: number; text: string; }`
  - `export interface ScopedFixProgress { done: number; total: number; path?: string; }`
  - `export interface ScopedFixPlan { edit?: WorkspaceEdit; renames?: ScopedRenameCandidate[]; skipped?: number; }`
  - `export interface ScopedFixRunContext { scope: FixScopeKind; target: SearchScope; files: readonly string[]; trigger: ScopedFixTrigger; selected?: readonly ScopedRenameCandidate[]; report(progress: ScopedFixProgress): void; signal: AbortSignal; }`
  - `export interface ScopedFixContribution { id: string; run(ctx: ScopedFixRunContext): Promise<ScopedFixPlan>; }`
  - `export function activeSolutionRoots(): string[]` / `solutionRootsFromModel(...)` maybe helper.
  - Local file list/scope target resolution helper `resolveFixScope(kind, file)` returning `{ target: SearchScope; roots?: string[] }` plus platform `walkScopedFiles` for local providers (reuses `fsReadDir`, skips hidden/ignored/excluded/symlinks, filters language extensions).
- `ContributedIntention` gains `scopedFix?: ScopedFixContribution`.
- `src/features/dotnet/solutionScope.ts`:
  - `activeDotnetSolutionScope()` using `useDotnet` model + Project view selection + active editor + `contextDotnetTarget`/enclosing solution rule; returns `{ path, roots: dirname(projectPath)... }` or null when ambiguous/absent.
  - On feature `activate()`, `registerSolutionScopeProvider(activeDotnetSolutionScope)` (and ensure `ensureDotnetModel` is started for projects with `.sln`? Existing activation may not; add only if a cheap check/selection; otherwise model loads as today; hide when unknown).
- [ ] **Step 1: Write failing tests**
  - `scopedFix.test.ts`: provider registration/last registered wins or ordered; `resolveFixScope` for file/folder/project; solution roots passed.
  - `solutionScope.test.ts`: selected `.sln` wins; active editor project chooses containing solution; sole solution fallback; multiple solutions ambiguous returns null; no solution returns null.
- [ ] **Step 2: Implement platform/provider/API**.
- [ ] **Step 3: Run** `pnpm vitest run src/platform/scopedFix.test.ts src/features/dotnet/solutionScope.test.ts` -> PASS.
- [ ] **Step 4: Commit**.

---

### Task 4: Intentions scoped submenu, LSP runner, rename checklist and local runner

**Files:**

- Create: `src/editor/lsp/scopedFix.ts`
- Create: `src/editor/lsp/ScopedFixDialogs.tsx` (checklist modal, or use existing Dialog in Popups)
- Modify: `src/editor/lsp/intentions.ts` (attach scope submenus to eligible server/local items; merge inspection controls)
- Modify: `src/editor/lsp/Popups.tsx`/`popupStore.ts` only if needed for merged submenu/checklist
- Modify: `src/platform/locales/text/en.json` and `zh.json`
- Tests: `src/editor/lsp/scopedFix.test.ts`, extend `src/editor/lsp/intentions.test.ts`

**Interfaces:**

- `src/editor/lsp/scopedFix.ts`:
  - `scopedFixMenuForAction(view, action, diagnostic): MenuItem[] | null` (File/Folder/Project/Solution items; returns null when ineligible).
  - `scopedFixMenuForLocal(view, item, contribution): MenuItem[]` (same scopes; uses local runner).
  - `runLspScopedFix(view, diagnostic, action, kind): Promise<void>`: allocate RequestId, show `upsertTask` with indeterminate/cancel, call `commands.lspScopedFix(...)` with `ScopedFixScope` mapping active path/folder/project or solution roots via `activeSolutionScope()`, handle progress channel, on `Rename` show checklist Dialog with `List` + checkboxes; on confirm call `commands.lspScopedFixRenames` with selected candidates; notifications summary; remove task; handle cancelled/no candidates/errors.
  - `runLocalScopedFix(view, item, contribution, kind)`: resolve files/scope, call contribution.run with AbortController/progress, show checklist if `renames`, on selected call again with `selected` and apply `plan.edit` through `commands.applyWorkspaceEdit`, report skipped/errors into task/notification.
  - title template helper on frontend for eligibility? Backend handles matching; frontend only eligibility (`diagnostic.code` present, action not disabled, no command, plugin/lazy excluded, diagnostic associated).
- `commandToScopedScope(kind, path): ScopedFixScope`.

- [ ] **Step 1: Write failing tests** in `scopedFix.test.ts` / `intentions.test.ts`:
  - Eligible quick fix with code gets submenu with File/Folder/Project and Solution when a provider exists; action without code/disabled/with command gets none; submenu preserves inspection controls after a separator.
  - Selecting scope invokes `commands.lspScopedFix` with expected `ScopedFixScope` and progress/cancel task lifecycle; Rename outcome opens checklist, confirm sends only selected candidates to `lspScopedFixRenames`; cancel removes task with no apply.
  - Local fake `scopedFix` contribution returns edit -> `applyWorkspaceEdit` called once; rename plan -> checklist then second call with selected.
- [ ] **Step 2: Implement UI/runner**; add `tx`/catalog entries for every label/notification/error.
- [ ] **Step 3: Run** `pnpm vitest run src/editor/lsp/scopedFix.test.ts src/editor/lsp/intentions.test.ts src/platform/locales/textCatalog.test.ts src/platform/i18n.test.ts` -> PASS.
- [ ] **Step 4: Typecheck** `pnpm typecheck` -> PASS.
- [ ] **Step 5: Commit**.

---

### Task 5: Docs, full checks, issue and PR

**Files:**

- Modify: `docs/en/guide/inspections.mdx` (and `docs/zh/guide/inspections.mdx`) describing scoped fixes/file/folder/project/solution, rename checklist, single undo, limits.
- No generated artifacts committed besides bindings/tests/docs.

- [ ] **Step 1: Update docs** with a short “Fix in scope” section and limits (requires stable diagnostic code/adapter; interactive fixes skipped; solution only when active).
- [ ] **Step 2: Run required checks from AGENTS.md**:
  - `cargo fmt --all --check`, `cargo clippy -p ide-workspace -p ide-host -p ide-lsp --all-targets -- -D warnings`
  - `cargo test -p ide-workspace` and targeted `cargo test -p ide-host scoped_fix`
  - `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm knip`, `pnpm build`
  - targeted vitest files + `pnpm vitest run src/platform/locales/textCatalog.test.ts src/platform/i18n.test.ts src/platform/webkitCompatibility.test.ts`
- [ ] **Step 3: Verify UX in the running app** if possible via Tauri MCP (or state clearly what was verified by tests) and collect evidence; no screenshots committed.
- [ ] **Step 4: Commit docs**, push branch to `origin`, open PR to `l0ng-ai/openidea` with `gh pr create --repo l0ng-ai/openidea --base main --head arreme:feat/apply-fix-scopes` using the PR template and a `Closes #<issue>` line; create the feature issue on `l0ng-ai/openidea` before the PR and include acceptance criteria from the spec.
