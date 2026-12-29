# Scoped fixes — design

Date: 2026-12-29
Branch: `feat/apply-fix-scopes`

## Intent

Let a fix offered in the editor be applied across a wider scope, like Rider's
**Fix in scope**: one quick fix, naming correction, analyzer fix or other
applicable action can be run over the current file, folder, project or .NET
solution. The scope chooses which occurrences are fixed; references still
follow through the existing workspace-wide Rename/refactoring machinery.

## Goals

- Offer a right-arrow submenu on supported fixes in the Intentions popup:
  File, Folder, Project and, when a .NET solution is available, Solution.
- Apply the same fix to every matching occurrence in that scope, using the
  language server's normal diagnostics and code actions.
- For rename-style naming fixes, show a checklist of occurrences (file, old
  symbol and proposed name where known) before renaming; references follow
  across the solution.
- Show progress and allow cancellation for a scope run; all edits from one run
  undo with a single Undo.
- Keep availability honest: show the scope submenu only for fixes that have a
  scoped-fix adapter that can run on files without an open editor.
- Give local inspections and plugins an opt-in adapter API; do not make every
  editor-bound intention look batchable.

## Non-goals

- Limiting Rename's reference search to a file or folder. Rename changes a
  symbol consistently everywhere; scope selects the declarations/fixes to run.
- Replacing Code Cleanup, Inspect Code or source.fixAll.
- Re-implementing language analyzers or naming rules in OpenIDEA. Analyzer
  fixes continue to come from language servers or local inspection providers.
- Applying arbitrary intentions that require a UI prompt, a server command
  that cannot run headlessly, or a scope-dependent choice per occurrence.

## Constraints

- LSP code actions have no portable stable fix ID. Servers identify fixes by
  title, kind and diagnostic association; titles may contain symbol names
  (`Fix name violation: m_OldName`).
- LSP diagnostics arrive as `producer/server + source + code`; the raw LSP
  diagnostic lives in backend server state and is needed in
  `textDocument/codeAction` context.
- Code actions can return multi-file `WorkspaceEdit`s and may need
  `codeAction/resolve`. Actions requiring interactive commands cannot be
  replayed across files.
- Local intentions are CodeMirror `EditorView`-bound facets today; there is no
  generic headless runner for them.
- One `apply_workspace_edit` call is one undo record. A scoped fix that applies
  multiple server edits sequentially must become one undo record.
- Analysis scopes support project, directory, files, pattern and file set, but
  not a .NET solution. Frontend `.sln`/`.slnx` discovery already exists
  (`src/platform/dotnet.ts`, dotnet/Unity stores).

## Approaches considered

1. **Generic replay only, triggered from the Intentions popup.** Inspect the
   scope, match diagnostics by rule and replay the chosen LSP action. Smallest
   change, but fragile for server-native fix-all and cannot cover local
   providers cleanly.
2. **Scoped-fix contract with adapters (chosen).** A fix descriptor and adapter
   registry: generic LSP replay as the default adapter, native server adapters
   where available, a bulk-rename path for naming fixes, and opt-in adapters
   for local inspections/plugins. Scope availability comes from the adapter.
3. **Rule selection inside Code Cleanup.** Reuses the cleanup batch runner but
   does not provide the Alt+Enter scoped-fix flow and makes bulk-rename
   selection awkward.

Approach 2 keeps the UI/flow Rider-like while making it honest about what each
fix can do.

## Design

### Scope model

`FixScope` values:

- `file`: the active document.
- `folder`: the active document's directory, recursively.
- `project`: the current OpenIDEA project root.
- `solution`: the active .NET/.Unity solution's files. Offered only when a
  solution is known/selected and can be resolved to project directories/files;
  absent otherwise.

Existing `ScopeChoice`/`SearchScope` stays the single way to resolve files.
Add solution resolution in the frontend from the dotnet/Unity solution model
(project paths → directories/files, respecting the existing file walker and
language/server filters). For scoped fixes, the backend receives a concrete
`SearchScope::Files` or a supported scope and applies the same ignores/excludes
as analysis.

**Active solution rule:** reuse the existing context/selection model. A
solution selected in the Project view wins; otherwise use the solution that
contains the active file's evaluated project. If the active file is in no
solution, use the only solution in the dotnet model (or the only Unity
solution). If several remain, hide the Solution scope rather than guessing.

### Fix descriptor and adapters

A `ScopedFix` descriptor is derived when the user chooses a fix:

- stable producer identity: language server name or local provider id;
- diagnostic rule: `source` + `code` (when present);
- chosen action signature: kind + title template
  (`Fix name violation: {symbol}`) + preference;
- optional adapter id and mode (`fix` or `rename`), plus trigger context
  (file, range, symbol text, diagnostic/action).

Adapters:

- **Eligibility:** the generic LSP adapter only offers a scope submenu for an
  action associated with a diagnostic that has a stable producer and a
  non-empty `code`. If the action carries no diagnostic tags, recover the
  trigger diagnostic from the open document's diagnostics only when exactly one
  diagnostic on the action's server intersects the action range; if that still
  leaves no `code`, withhold the scope submenu. Never use a "sole action of the
  kind" guess.
- **Generic LSP adapter (built in):** scans files in scope, obtains fresh
  diagnostics, matches diagnostics by server/source/code, asks for code actions
  with the original diagnostic context, and selects the equivalent action.
  Matching is exact title first, then a title template with the trigger symbol
  text substituted (covers titles containing identifiers). Every other
  candidate is skipped and reported, never guessed. Actions needing an
  interactive/client command or unresolved lazy plugin behavior are not
  scoped. Edits are resolved with `codeAction/resolve` when needed.
- **Generic rename mode:** the generic adapter enters rename mode when the
  diagnostic/action text identifies a naming/rename fix (for example the title
  or diagnostic message mentions “rename”, “naming” or “name violation”) and
  resolving the chosen action replaces the identifier at the diagnostic range
  with a new identifier. The trigger symbol text/range comes from the
  diagnostic range; the proposed name comes from the resolved action edit. If
  either cannot be read unambiguously, it stays an ordinary replay fix. So
  naming fixes with a diagnostic code reach the bulk checklist without a
  server-specific adapter.
- **Native server adapter hook:** backend adapters keyed by server can answer
  a rule/action with a native fix-all operation where the server supports one.
  The generic replay is the fallback; adapters are registered in one place and
  covered by mock-server tests.
- **Local/plugin adapter:** optional `scopedFix` contribution on a
  `ContributedIntention` supplies a stable id, mode and a headless
  collector/applier. In the first PR this API is for in-app frontend providers
  only; there is no WIT/plugin SDK surface change. Local fixes without this are
  not offered a scope submenu. Tests include a fake provider; existing local
  inspections can adopt the API incrementally.
- **Bulk-rename mode:** the adapter returns rename candidates (file, range, old
  name, proposed name) instead of immediately applying. The UI shows a
  checklist; selected candidates are sent to the backend, which applies them
  through the backend Rename implementation (policy check, prepare-rename,
  rename and Python mentions) rather than the interactive editor rename UI, so
  all selected renames can run in the same transaction.

### Execution engine

A backend host command orchestrates LSP scoped fixes so cancellation, document
ownership and language-server access stay consistent:

1. Resolve target files in the chosen scope (reuse analysis file walking and
   server/language filtering).
2. Scan candidates with progress events:
   - open files transiently/headlessly through the shared document layer;
   - collect diagnostics (pull or publish, reusing Inspect Code behavior);
   - match the descriptor and resolve candidate actions/edits;
   - for rename mode stop after candidate collection for the checklist.
3. Apply through the document layer inside one workspace-edit transaction:
   - direct fixes apply in an order that tolerates earlier edits changing later
     positions; a later re-scan/loop handles remaining matches and stops on no
     progress;
   - rename selections run the shared backend Rename routine for each chosen
     symbol and feed its edits into the same transaction;
   - the transaction records the pre-run state of every touched file and
     creates one undo record / `WorkspaceEditApplied` event. Undo restores every
     touched file in one step.
4. Report summary (files changed, occurrences fixed, skipped/ambiguous, errors).

**Transaction and failure boundary:** direct fixes apply immediately (there is
no post-staging preview prompt); the rename checklist is the confirmation for
rename mode. The transaction is all-or-nothing: cancel, a stale precondition or
an unrecoverable edit rolls back every change staged in that run and leaves no
undo record. While a run is in progress its progress is in Background Tasks;
it emits no partial summary as success. Open documents may receive the staged
edits as each step runs, then return to their pre-run text if the group aborts;
the group commits (emits one undo record) only after the last step succeeds.
Large scopes confirm first using the existing Code Cleanup threshold
convention.

For a **local `scopedFix` provider** the collector/applier runs in the
frontend, because local inspection code and `EditorState` live there. Its
adapter returns a concrete plan (`WorkspaceEdit` and/or rename candidates)
using the same frontend task/cancel UI and sends edits to the backend through a
single transactional apply command, so the undo and failure semantics match
the LSP path. There is one descriptor/UI/apply contract, with LSP adapters
executed by the backend command and local adapters executed frontend-side.

### UI

- In the Intentions list, eligible fix rows get a right-arrow submenu with
  `Apply in File`, `Apply in Folder`, `Apply in Project` and, when available,
  `Apply in Solution`.
- Existing inspection controls (Edit profile setting / Disable inspection /
  suppressed rules) remain in the same submenu after the scope choices; merge
  instead of the current `!item.submenu` exclusion.
- Rename-mode runs open a checklist dialog with checkboxes and file/range
  context; Apply runs the selected renames and shows task progress.
- Notifications/hints report empty scopes, skips and cancellations. New strings
  go through the text catalog (`en.json` + `zh.json`).

### Reused pieces

- `files_in_scope` / `SearchScope` and `InspectHost`/`inspect_files` for batch
  diagnostics; `LspManager` code-action query/resolve/apply paths.
- `WorkspaceEdit`, `apply_workspace_edit`, preview popup and workspace history.
- Existing Rename (`lsp_rename`/`startRename`) for rename mode.
- Background Tasks API (`upsertTask`, cancellation) and `Dialog`/`List`/`Checkbox`.

## Testing

- Backend (`ide-lsp`/`ide-host` mock server): scan matches rule across files,
  resolves actions, skips ambiguous/interactive fixes, withholds actions
  without a stable diagnostic code, applies multiple edits, one undo record
  restores all files, cancellation/error rolls the whole group back, native
  adapter hook selected when registered.
- Frontend (`intentions`, `scope`, analysis): scope submenu only for supported
  fixes, title-template matching tests, solution scope resolution/active
  solution rule, submenu merges inspection controls, rename checklist and
  selected-only apply, fake local `scopedFix` provider, progress/cancel/
  notification behavior.
- Existing analysis/rename/workspace-edit tests must stay green.

## Left to the builder

Exact Rust type names, module placement and event payload shape, and the exact
summary wording after UI review. Concrete native server adapters beyond the
generic LSP adapter may be added incrementally; the first PR needs the generic
LSP adapter, rename mode, workspace-edit transaction, scope UI and local opt-in
contract.
