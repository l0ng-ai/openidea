/** Actions of the LSP editor layer (ids from keymaps/intellij-macos.ts). */
import { gotoSourceDefinition, openProjectConfig, openTsServerLog, TYPESCRIPT_WHEN } from "./typescriptCommands";
import { generateActionIcon, hasImplementMethodsId, isGenerateAction } from "./generate";
import type { EditorView } from "@codemirror/view";
import { executeAction, registerActions, type Action } from "@/platform/actions";
import {
  activeEditor,
  attachDocument,
  editorsFor,
  focusedCellEditor,
  registerSaveParticipant,
  whenSynced,
  type DocumentAttachment,
  type TextEditorHandle,
} from "@/editor/api";
import { call, commands, nextRequestId, type GotoKind } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { validateLanguages } from "@/platform/languageSettings";
import type { ExternalFormatter, Settings } from "@/bindings";
import {
  basicCompletion,
  chooseLookupItemReplace,
  LOOKUP_VISIBLE,
  REPLACE_ACTION,
  smartTypeCompletion,
} from "./completion";
import { SMART_TYPE_LANGUAGES } from "./smartCompletion";
import { hasOverloads, SIGNATURE_OVERLOADS, switchOverload, triggerSignatureHelp } from "./signature";
import { externalDocumentation, quickDefinition, quickDocumentation } from "./hover";
import { expressionTypeInfo } from "./typeInfo";
import { showMacroExpansion } from "./macroExpansion";
import { findUsagesInFile, gotoHighlightedUsage, gotoTargets, highlightUsages } from "./navigation";
import { gotoDiagnostic, showErrorDescription } from "./diagnostics";
import { acceptImportHint } from "./importPopup";
import { applyKindSilently, applyQuickFix, runKindAction, showIntentions } from "./intentions";
import { alsoInDiff, docOf, lspRequest, reportLspError } from "./lsp";
import { languageSemantics } from "./semantic";
import { ensureLanguageSemantics, type GenerateEntry } from "./semantic/languages";
import { openTypeFromJson } from "./semantic/go/generateFromJson";
import { caretAnchor, openPopup } from "./popupStore";
import { workflowSettings, type ActionsOnSaveValid } from "@/platform/workflowSettings";
import { startRename } from "./rename";
import {
  fixRuffDocument,
  formatAsFile,
  formatAttachedDocument,
  formatDocument,
  reformatCode,
  reformatDialog,
  snapshotImports,
  vcsChangedRanges,
  type FormatResult,
} from "./format";
import { showHint } from "./hint";
import { lazyFunction } from "@/platform/lazyFunction";
import { evaluateWhen } from "@/platform/context";
import { isolateHistory } from "@codemirror/commands";
import { textEditsToChanges } from "./positions";
import { ChangeSet } from "@codemirror/state";
import { tx } from "@/platform/i18n";

/** Editor actions apply to the active text editor unless a tool window or popup owns the keyboard. */
/** The editor tab, or a popup run on it (Find Action); not while a preview has focus (its keys are its own). */
export const EDITOR_WHEN = "textEditorActive && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus";

/**
 * Languages whose servers (or, for Python and shell scripts, the editor itself) offer Generate (constructors,
 * accessors, overrides…). Elsewhere the Generate shortcut (⌘N / Alt+Insert) yields to the New popup, as in IDEA.
 */
const GENERATE_LANGUAGES = [
  "java",
  "kotlin",
  "scala",
  "groovy",
  "rust",
  "go",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "c",
  "cpp",
  "objective-c",
  "objective-cpp",
  "csharp",
  "swift",
  "dart",
  "php",
  "python",
  "shellscript",
];
/** Markdown has a table of contents to generate, but only in the source: a preview has no caret to put it at. */
export const GENERATE_KEY_WHEN = [
  ...GENERATE_LANGUAGES.map((id) => `editorLangId == ${id}`),
  "editorLangId == markdown && editorTextFocus",
].join(" || ");

function withEditor(run: (view: EditorView) => unknown): Action["run"] {
  return () => {
    // While a notebook cell editor has focus it is the editor the action runs in
    // (the notebook publishes the editor context keys for it), never the last text tab.
    const cell = focusedCellEditor();
    if (cell) {
      void run(cell);
      return;
    }
    const ed = activeEditor();
    if (!ed) return;
    void run(ed.view);
  };
}

/** The editor showing `path` once it is mounted (opening a file renders its editor a little later). */
async function mountedEditor(path: string, frames = 60): Promise<TextEditorHandle | null> {
  for (let i = 0; i < frames; i++) {
    const ed = editorsFor(path)[0];
    if (ed) return ed;
    // oxlint-disable-next-line no-await-in-loop -- polling for the editor to mount; each delay follows the previous check
    await new Promise((r) => setTimeout(r, 16));
  }
  return null;
}

/** The editor of `path` (opened first), else the active editor. */
async function editorAt(path: unknown): Promise<TextEditorHandle | null> {
  let ed = activeEditor();
  if (typeof path === "string" && ed?.ctx.path !== path) {
    await maybeEditorService()?.openFile(path, { focus: true });
    ed = await mountedEditor(path);
  }
  return ed ?? null;
}

/** Runs on the file `{ path }` (opened in the editor first, as from the project view), else on the active editor. */
function inFile(run: (view: EditorView) => unknown): Action["run"] {
  return async ({ arg }) => {
    const ed = await editorAt(typeof arg === "string" ? arg : (arg as { path?: unknown } | undefined)?.path);
    if (ed) await run(ed.view);
  };
}

const reformat = (v: EditorView) => reformatCode(v);
/** WebStorm's Fix ESLint Problems: vscode-eslint's fix-all for the whole file. */
const fixEslintProblems = (v: EditorView) =>
  runKindAction(v, "source.fixAll.eslint", {
    whole: true,
    none: "No ESLint problems to fix",
    label: "Fix ESLint Problems",
  });
/** WebStorm's Fix Stylelint Problems: vscode-stylelint's fix-all for the whole file. */
const fixStylelintProblems = (v: EditorView) =>
  runKindAction(v, "source.fixAll.stylelint", {
    whole: true,
    none: "No Stylelint problems to fix",
    label: "Fix Stylelint Problems",
  });
/**
 * typescript-language-server's organize imports only sorts and merges them; removing the unused
 * ones is its own action, so Optimize Imports runs that first in these languages.
 */
const REMOVE_UNUSED_IMPORTS_FIRST = new Set(["javascript", "javascriptreact", "typescript", "typescriptreact"]);

/** Removes unused imports where the server keeps that apart from organizing them; true when it did. */
export async function removeUnusedImports(
  target: EditorView | DocumentAttachment,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const language = ("context" in target ? target.context() : docOf(target))?.language;
  if (!language || !REMOVE_UNUSED_IMPORTS_FIRST.has(language)) return false;
  return applyKindSilently(target, "source.removeUnusedImports", signal);
}

const optimizeImports = async (v: EditorView) => {
  if (await removeUnusedImports(v)) {
    // Then sort what is left; there may be nothing to sort.
    await applyKindSilently(v, "source.organizeImports");
    return;
  }
  return runKindAction(v, "source.organizeImports", {
    whole: true,
    none: "Optimize imports is not available",
    label: "Optimize Imports",
  });
};

/**
 * Optimize Imports in a merge result, which has no document of its own: the text is organized
 * as the file it will be written to (`formatAsFile`), like Reformat Code there.
 */
export async function optimizeSnapshotImports(view: EditorView, path: string): Promise<void> {
  const incomplete = view.state
    .facet(snapshotImports)
    .map((s) => s.incomplete?.(view.state))
    .find(Boolean);
  if (incomplete) {
    runSnapshotImports(view, "organize");
    showHint(view, incomplete);
    return;
  }
  const start = view.state.doc;
  let text = start;
  let changes = ChangeSet.empty(start.length);
  // As in `removeUnusedImports`: TypeScript and JavaScript servers drop unused imports apart.
  const kinds = /\.[cm]?[jt]sx?$/i.test(path)
    ? ["source.removeUnusedImports", "source.organizeImports"]
    : ["source.organizeImports"];
  try {
    for (const kind of kinds) {
      // oxlint-disable-next-line no-await-in-loop -- each kind applies to the previous one's result
      const edits = await lspRequest(() => commands.lspSourceActionText(path, text.toString(), kind, nextRequestId()));
      const step = ChangeSet.of(textEditsToChanges(text, edits), text.length);
      changes = changes.compose(step);
      text = step.apply(text);
    }
  } catch (e) {
    // Without the server, imports are still organized locally; report only when that changed nothing.
    if (!runSnapshotImports(view, "organize")) reportLspError(view, e, true);
    return;
  }
  // Typed over while the server worked: the edits no longer fit.
  if (view.state.doc === start && !changes.empty) view.dispatch({ changes, userEvent: "input.format" });
  runSnapshotImports(view, "cleanUp");
}

/** Runs a local `snapshotImports` step on the current text; true when it changed it. */
function runSnapshotImports(view: EditorView, step: "cleanUp" | "organize"): boolean {
  let changed = false;
  for (const imports of view.state.facet(snapshotImports)) {
    const spec = imports[step]?.(view.state);
    if (!spec) continue;
    view.dispatch({ ...spec, userEvent: "input.format" });
    changed = true;
  }
  return changed;
}

/** Languages Rearrange Code arranges (backend `doc_rearrange`). */
export const REARRANGE_LANGUAGES: readonly string[] = [
  "python",
  "java",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
];

/**
 * Rearrange Code: class members in arrangement order (Python, Java, TypeScript, JavaScript), as one
 * undo step. `quiet` (Reformat File, Actions on Save) leaves out the hints.
 */
async function rearrange(view: EditorView, quiet = false) {
  const doc = docOf(view);
  if (!doc || doc.readOnly || !REARRANGE_LANGUAGES.includes(doc.language)) return;
  await whenSynced(view);
  const state = view.state;
  let edits;
  try {
    edits = await call(commands.docRearrange(doc.doc));
  } catch (e) {
    reportLspError(view, e, !quiet);
    return;
  }
  if (view.state.doc !== state.doc) {
    if (!quiet) showHint(view, "The file changed while rearranging; try again");
    return;
  }
  if (!edits.length) {
    if (!quiet) showHint(view, "Nothing to rearrange: members are in order, or moving them could change the class");
    return;
  }
  view.dispatch({
    changes: textEditsToChanges(state.doc, edits),
    userEvent: "format.rearrange",
    annotations: isolateHistory.of("full"),
    scrollIntoView: false,
  });
}

export interface CleanupOptions {
  fixAll?: boolean;
  optimizeImports?: boolean;
  reformat?: boolean;
  /** Reformats only the lines changed since the last commit (IDEA's "Only VCS changed text"). */
  changedTextOnly?: boolean;
}

/** Code Cleanup of one document: the server's fix-all, organize imports, then reformat (whose result it returns). */
async function cleanup(
  target: EditorView | DocumentAttachment,
  o: CleanupOptions,
  signal?: AbortSignal,
): Promise<FormatResult | null> {
  if (signal?.aborted) return null;
  if (o.fixAll !== false) await applyKindSilently(target, "source.fixAll", signal);
  if (signal?.aborted) return null;
  if (o.optimizeImports !== false) {
    await removeUnusedImports(target, signal);
    if (signal?.aborted) return null;
    await applyKindSilently(target, "source.organizeImports", signal);
  }
  if (signal?.aborted || o.reformat === false) return null;
  const ranges = o.changedTextOnly ? await vcsChangedRanges(target) : undefined;
  if (signal?.aborted) return null;
  return "context" in target
    ? formatAttachedDocument(target, ranges, signal)
    : formatDocument(target, { explicit: false, selectionOnly: false, ranges, signal });
}

/** Clean up and save one file of a background batch through its shared document. */
export async function cleanupFile(path: string, o: CleanupOptions, signal?: AbortSignal): Promise<FormatResult | null> {
  if (signal?.aborted) return null;
  const doc = await attachDocument(path, { preserveTabHistory: true }).catch(() => null);
  if (!doc) return null;
  try {
    if (signal?.aborted) return null;
    const before = doc.contents();
    const result = await cleanup(doc, o, signal);
    // Save only when cleanup actually edited the document: avoids saving unrelated
    // unsaved edits in untouched open tabs or writing a file cancelled before edits,
    // while still flushing an earlier completed step so unopened models do not leak dirty.
    if (!doc.contents().eq(before)) await doc.save({ exact: true });
    return result;
  } finally {
    doc.release();
  }
}

const generateItem = (e: GenerateEntry) => ({
  id: e.id,
  label: tx(e.label),
  icon: e.icon,
  disabled: e.disabled ? tx(e.disabled) : null,
  run: () => void e.run(),
});

/** Code action titles of Implement Methods (⌃I) and Override Methods (⌃O). */
export const IMPLEMENT_TITLE =
  /\bimplement\b|\b(add|generate) (missing|unimplemented|all missing)\b|missing (members|methods|trait items)/i;
// Adding @Override to an existing method is a separate quick fix.
export const OVERRIDE_TITLE = /(?:^|[^\w@])override\b/i;

const refactorings = () => import("@/editor/refactor");
const refactorThis = lazyFunction(refactorings, "refactorThis");
const runRefactoring = lazyFunction(refactorings, "runRefactoring");
const safeDelete = lazyFunction(refactorings, "safeDelete");
const showNothingHere = lazyFunction(refactorings, "showNothingHere");
const startHierarchyRefactoring = lazyFunction(refactorings, "startHierarchyRefactoring");

function editorAction(
  id: string,
  title: string,
  category: string,
  run: (view: EditorView) => unknown,
  extra: Partial<Action> = {},
): Action {
  return { id, title, category, when: EDITOR_WHEN, run: withEditor(run), ...extra };
}

const gotoAction = (id: string, title: string, kind: GotoKind, extra?: Partial<Action>) => {
  const run = (v: EditorView) => gotoTargets(v, kind);
  return alsoInDiff(editorAction(id, title, "Navigate", run, extra), run);
};

/**
 * Whether saving a `language` file formats it: Format on save, or Run on save of an external
 * formatter. dprint's covers any language its configuration does (the backend decides).
 */
export function formatsOnSave(settings: Settings | null, language: string): boolean {
  const { prettier, oxfmt, biome, dprint, ruff, black } = validateLanguages(settings?.languages);
  // MDX follows the Markdown entry of the formatters' language lists (as in the backend).
  const entry = language === "mdx" ? "markdown" : language;
  return (
    !!settings?.editor?.formatOnSave ||
    dprint.runOnSave ||
    [prettier, oxfmt, biome, ruff, black].some(
      (formatter) => formatter.runOnSave && formatter.languages.includes(entry),
    )
  );
}

/** Whether saving a Python file applies Ruff's safe lint fixes, independently of formatting. */
export function ruffFixesOnSave(settings: Settings | null, language: string): boolean {
  return language === "python" && validateLanguages(settings?.languages).ruff.fixOnSave;
}

/** Ruff safe fixes, then format on save, run by editor/core before writing the current text. */
export function registerFormatOnSave(): () => void {
  return registerSaveParticipant({
    id: "lsp.formatOnSave",
    order: 50,
    beforeSave: async (ctx, handle) => {
      if (!handle || ctx.readOnly) return;
      const settings = useProject.getState().settings;
      if (ruffFixesOnSave(settings, ctx.language)) await fixRuffDocument(handle.view);
      if (formatsOnSave(settings, ctx.language))
        await formatDocument(handle.view, { explicit: false, selectionOnly: false, onSave: true });
    },
  });
}

/** Settings › Tools › Actions on Save: optimize imports / rearrange / code cleanup, before reformatting. */
export function registerActionsOnSave(): () => void {
  const participant = (id: string, order: number, kind: string, enabled: (s: ActionsOnSaveValid) => boolean) =>
    registerSaveParticipant({
      id,
      order,
      beforeSave: async (ctx, handle) => {
        if (!handle || ctx.readOnly || !enabled(workflowSettings().actionsOnSave)) return;
        await applyKindSilently(handle.view, kind);
      },
    });
  const disposers = [
    participant("lsp.organizeImportsOnSave", 40, "source.organizeImports", (s) => s.optimizeImports),
    registerSaveParticipant({
      id: "lsp.rearrangeOnSave",
      order: 42,
      beforeSave: async (ctx, handle) => {
        if (!handle || ctx.readOnly || !workflowSettings().actionsOnSave.rearrange) return;
        await rearrange(handle.view, true);
      },
    }),
    participant("lsp.cleanupOnSave", 45, "source.fixAll", (s) => s.cleanup),
  ];
  return () => disposers.forEach((d) => d());
}

/** A focused diff pane that edits an open, writable document (not a read-only revision). */
const editableDiffDoc = (view: EditorView) => {
  const doc = docOf(view);
  return !!doc && !doc.readOnly && !view.state.readOnly;
};

/**
 * Formatting on a focused diff pane or preview: the editable side of a file, and a merge result,
 * which is formatted as the file it will be. On a read-only side it says so instead of doing nothing.
 */
const formatInDiff = (format: (view: EditorView) => unknown) => (view: EditorView) => {
  const doc = docOf(view);
  const editable = doc ? !doc.readOnly : !view.state.readOnly && view.state.facet(formatAsFile) !== null;
  return editable ? format(view) : showHint(view, "This view is read-only");
};

/** As `formatInDiff`, for the lint fixes, which need the file's document (a merge result has none). */
const fixInDiff = (fix: (view: EditorView) => unknown) => (view: EditorView) =>
  editableDiffDoc(view) ? fix(view) : showHint(view, "This view is read-only");
/**
 * Panes the formatters (`withSnapshot`) or the fixes run on, or say are read-only: not an editable
 * view of no file (the TODO preview, a staged index pane), where they stay off as before.
 */
const fileOrReadOnly =
  (withSnapshot: boolean) =>
  (view: EditorView): boolean =>
    !!docOf(view) || view.state.readOnly || (withSnapshot && view.state.facet(formatAsFile) !== null);

const reformatWith = (id: string, title: string, tool: ExternalFormatter, keywords: string[]) => {
  const run = (v: EditorView) => formatDocument(v, { explicit: true, tool });
  return alsoInDiff(editorAction(id, title, "Code", run, { keywords }), formatInDiff(run), fileOrReadOnly(true));
};

/** Only while parameter info lists several signatures: its keys do something else otherwise. */
const overloadAction = (id: string, title: string, dir: 1 | -1) => {
  const run = (v: EditorView) => switchOverload(v, dir);
  return alsoInDiff(
    editorAction(id, title, "Code", run, {
      when: `${EDITOR_WHEN} && ${SIGNATURE_OVERLOADS}`,
      keyWhen: SIGNATURE_OVERLOADS,
      keywords: ["parameter info", "signature"],
    }),
    run,
    hasOverloads,
  );
};

export function registerLspActions(): () => void {
  return registerActions([
    alsoInDiff(
      editorAction("code.completion", "Basic", "Code Completion", (v) => basicCompletion(v), {
        icon: "list",
        keywords: ["code completion", "basic completion", "autocomplete"],
      }),
      (v) => basicCompletion(v),
      editableDiffDoc,
    ),
    alsoInDiff(
      editorAction("code.smartTypeCompletion", "Smart Type", "Code Completion", smartTypeCompletion, {
        when: `${EDITOR_WHEN} && (${[...SMART_TYPE_LANGUAGES].map((id) => `editorLangId == ${id}`).join(" || ")})`,
        keywords: ["smart completion", "smart type completion", "expected type"],
      }),
      (v) => smartTypeCompletion(v),
      (v) => editableDiffDoc(v) && SMART_TYPE_LANGUAGES.has(docOf(v)!.language),
    ),
    editorAction(REPLACE_ACTION, "Choose Lookup Item Replace", "Code Completion", chooseLookupItemReplace, {
      when: `editorTextFocus && ${LOOKUP_VISIBLE}`,
      keywords: ["accept suggestion", "Tab"],
    }),
    alsoInDiff(
      editorAction("code.parameterInfo", "Parameter Info", "Code", (v) => triggerSignatureHelp(v, true)),
      (v) => triggerSignatureHelp(v, true),
      editableDiffDoc,
    ),
    overloadAction("code.previousMethodOverload", "Previous Method Overload", -1),
    overloadAction("code.nextMethodOverload", "Next Method Overload", 1),
    editorAction("code.quickDocumentation", "Quick Documentation", "Code", quickDocumentation, {
      keywords: ["javadoc", "docs", "hover"],
    }),
    editorAction("code.externalDocumentation", "External Documentation", "Code", externalDocumentation, {
      keywords: ["external docs", "manual", "browser", "shift+f1", "stdlib", "python"],
    }),
    editorAction("code.quickDefinition", "Quick Definition", "Code", quickDefinition),
    editorAction(
      "code.quickTypeDefinition",
      "Quick Type Definition",
      "View",
      (v) => quickDefinition(v, "typeDefinition"),
      {
        keywords: ["type declaration", "preview"],
      },
    ),
    editorAction(
      "code.showIntentions",
      "Show Context Actions",
      "Code",
      (v) => (acceptImportHint(v) ? undefined : showIntentions(v)),
      {
        icon: "bulb-grey",
        keywords: ["intention", "quick fix", "lightbulb"],
      },
    ),
    editorAction("code.applyQuickFix", "Apply Quick Fix", "Code", applyQuickFix, {
      keywords: ["fix error", "problem", "lightbulb"],
    }),
    // Also in a diff or a preview (Find in Files), as are the formatters and fixes below.
    alsoInDiff(
      editorAction("code.reformat", "Reformat Code", "Code", reformat, {
        icon: "reformat-code",
        keywords: ["format", "prettier"],
      }),
      formatInDiff(reformat),
      () => true,
    ),
    reformatWith("code.reformatWithPrettier", "Reformat with Prettier", "prettier", ["format", "prettier"]),
    reformatWith("code.reformatWithOxfmt", "Reformat with oxfmt", "oxfmt", ["format", "oxfmt", "oxc"]),
    reformatWith("code.reformatWithBiome", "Reformat with Biome", "biome", ["format", "biome"]),
    reformatWith("code.reformatWithDprint", "Reformat with dprint", "dprint", ["format", "dprint"]),
    reformatWith("code.reformatWithRuff", "Reformat with Ruff", "ruff", ["format", "ruff", "python"]),
    reformatWith("code.reformatWithBlack", "Reformat with Black", "black", ["format", "black", "python"]),
    editorAction("code.reformatDialog", "Reformat File…", "Code", (v) =>
      reformatDialog(v, {
        optimizeImports: (view) => applyKindSilently(view, "source.organizeImports"),
        rearrange: REARRANGE_LANGUAGES.includes(docOf(v)?.language ?? "") ? (view) => rearrange(view, true) : undefined,
      }),
    ),
    alsoInDiff(
      editorAction("code.fixEslintProblems", "Fix ESLint Problems", "Code", fixEslintProblems, {
        keywords: ["eslint", "lint", "fix all"],
      }),
      fixInDiff(fixEslintProblems),
      fileOrReadOnly(false),
    ),
    alsoInDiff(
      editorAction("code.fixStylelintProblems", "Fix Stylelint Problems", "Code", fixStylelintProblems, {
        keywords: ["stylelint", "lint", "css", "fix all"],
      }),
      fixInDiff(fixStylelintProblems),
      fileOrReadOnly(false),
    ),
    editorAction("code.rearrange", "Rearrange Code", "Code", (v) => rearrange(v), {
      when: `${EDITOR_WHEN} && (${REARRANGE_LANGUAGES.map((id) => `editorLangId == ${id}`).join(" || ")})`,
      keywords: ["arrange", "sort", "members", "methods", "order"],
    }),
    alsoInDiff(
      editorAction("code.optimizeImports", "Optimize Imports", "Code", optimizeImports, {
        keywords: ["organize imports"],
      }),
      (view) => optimizeSnapshotImports(view, view.state.facet(formatAsFile)!),
      (view) => !view.state.readOnly && view.state.facet(formatAsFile) !== null,
    ),
    // Project view / editor tab variants: `{ path }` of a file, opened first.
    {
      id: "code.reformatFile",
      title: "Reformat File",
      category: "Code",
      hidden: true,
      when: "projectOpen",
      run: inFile(reformat),
    },
    {
      id: "code.cleanupFile",
      title: "Code Cleanup in File",
      description:
        "Code Cleanup on `{ path, fixAll?, optimizeImports?, reformat? }` (all steps by default), opened first.",
      category: "Code",
      hidden: true,
      when: "projectOpen",
      run: (c) => {
        const o = (c.arg ?? {}) as CleanupOptions;
        return inFile((v) => cleanup(v, o))(c);
      },
    },
    {
      id: "code.optimizeImportsFile",
      title: "Optimize Imports in File",
      category: "Code",
      hidden: true,
      when: "projectOpen",
      run: inFile(optimizeImports),
    },
    gotoAction("navigate.declaration", "Go to Declaration or Usages", "definition", { keywords: ["definition"] }),
    gotoAction("navigate.implementation", "Go to Implementation(s)", "implementation"),
    gotoAction("navigate.typeDeclaration", "Go to Type Declaration", "typeDefinition"),
    editorAction("navigate.sourceDefinition", "Go to Source Definition", "Navigate", gotoSourceDefinition, {
      when: `${EDITOR_WHEN} && (${TYPESCRIPT_WHEN})`,
      keywords: ["implementation", "javascript", "node_modules", "d.ts"],
    }),
    editorAction("typescript.goToProjectConfig", "Go to Project Configuration", "TypeScript", openProjectConfig, {
      when: `${EDITOR_WHEN} && (${TYPESCRIPT_WHEN})`,
      keywords: ["tsconfig", "jsconfig"],
    }),
    editorAction("typescript.openTsServerLog", "Open TS Server Log", "TypeScript", openTsServerLog, {
      when: `${EDITOR_WHEN} && (${TYPESCRIPT_WHEN})`,
      keywords: ["tsserver", "vtsls", "log"],
    }),
    editorAction("navigate.nextError", "Next Highlighted Error", "Navigate", (v) => gotoDiagnostic(v, 1)),
    editorAction("navigate.prevError", "Previous Highlighted Error", "Navigate", (v) => gotoDiagnostic(v, -1)),
    editorAction("code.showErrorDescription", "Error Description", "View", showErrorDescription, {
      keywords: ["problem", "warning", "tooltip"],
    }),
    editorAction("find.highlightUsages", "Highlight Usages in File", "Find", highlightUsages),
    editorAction("find.usagesInFile", "Find Usages in File", "Find", findUsagesInFile),
    // Shares Next / Previous Occurrence's key on Windows (as in IDEA): that runs without highlighted usages.
    editorAction(
      "navigate.nextHighlightedUsage",
      "Next Highlighted Usage",
      "Navigate",
      (v) => gotoHighlightedUsage(v, 1) || executeAction("navigate.nextOccurrence"),
      { keyWhen: "editorTextFocus" },
    ),
    editorAction(
      "navigate.prevHighlightedUsage",
      "Previous Highlighted Usage",
      "Navigate",
      (v) => gotoHighlightedUsage(v, -1) || executeAction("navigate.prevOccurrence"),
      { keyWhen: "editorTextFocus" },
    ),
    {
      // Also outside an editor, where nothing applies: IDEA's "Nothing here" popup.
      id: "refactor.thisMenu",
      title: "Refactor This…",
      category: "Refactor",
      when: "projectOpen",
      run: ({ ctx }) => {
        // A focused notebook cell is the editor here, like for Show Context Actions.
        const cell = focusedCellEditor();
        if (cell && evaluateWhen(EDITOR_WHEN, ctx)) return refactorThis(cell, startRename);
        const ed = activeEditor();
        if (ed && evaluateWhen(EDITOR_WHEN, ctx)) return refactorThis(ed.view, startRename);
        return showNothingHere();
      },
    },
    editorAction("refactor.rename", "Rename…", "Refactor", startRename),
    editorAction("refactor.extractVariable", "Introduce Variable…", "Refactor", (v) =>
      runRefactoring(v, "extractVariable"),
    ),
    editorAction("refactor.extractMethod", "Extract Method…", "Refactor", (v) => runRefactoring(v, "extractMethod")),
    editorAction("refactor.extractConstant", "Introduce Constant…", "Refactor", (v) =>
      runRefactoring(v, "extractConstant"),
    ),
    editorAction("refactor.extractField", "Introduce Field…", "Refactor", (v) => runRefactoring(v, "extractField")),
    editorAction("refactor.extractParameter", "Introduce Parameter…", "Refactor", (v) =>
      runRefactoring(v, "extractParameter"),
    ),
    editorAction("refactor.extractInterface", "Extract Interface…", "Refactor", (v) =>
      runRefactoring(v, "extractInterface"),
    ),
    editorAction("refactor.extractTypeAlias", "Extract Type Alias…", "Refactor", (v) =>
      runRefactoring(v, "extractTypeAlias"),
    ),
    editorAction("refactor.move", "Move…", "Refactor", (v) => runRefactoring(v, "move")),
    editorAction("refactor.changeSignature", "Change Signature…", "Refactor", (v) =>
      runRefactoring(v, "changeSignature"),
    ),
    editorAction("refactor.safeDelete", "Safe Delete…", "Refactor", safeDelete),
    editorAction("refactor.invertBoolean", "Invert Boolean…", "Refactor", (v) => runRefactoring(v, "invertBoolean")),
    editorAction(
      "code.generate",
      "Generate…",
      "Code",
      (v) =>
        runKindAction(v, "", {
          predicate: isGenerateAction,
          range: languageSemantics(docOf(v)?.language)?.generateRange,
          none: "Nothing to generate here",
          label: tx("Generate"),
          compact: true,
          actionIcon: generateActionIcon,
          fallback: async () => {
            const language = docOf(v)?.language;
            // Right after the file opens, its language's module can still be loading.
            await ensureLanguageSemantics(language);
            const entries = languageSemantics(language)?.generate?.(v) ?? [];
            if (!entries.length) return false;
            openPopup({
              kind: "list",
              anchor: caretAnchor(v, v.state.selection.main.head),
              title: tx("Generate"),
              compact: true,
              items: entries.map(generateItem),
            });
            return true;
          },
          extraItems: () => {
            const semantics = languageSemantics(docOf(v)?.language);
            return semantics?.generateWithServer ? (semantics.generate?.(v) ?? []).map(generateItem) : [];
          },
        }),
      { keyWhen: GENERATE_KEY_WHEN },
    ),
    editorAction("code.generateGoTypeFromJson", "Generate Go Type from JSON…", "Code", openTypeFromJson, {
      when: `${EDITOR_WHEN} && editorLangId == go && !editorReadOnly`,
    }),
    editorAction("refactor.inline", "Inline…", "Refactor", (v) => runRefactoring(v, "inline")),
    editorAction("refactor.pullMembersUp", "Pull Members Up…", "Refactor", (v) =>
      startHierarchyRefactoring(v, "pullUp"),
    ),
    editorAction("refactor.pushMembersDown", "Push Members Down…", "Refactor", (v) =>
      startHierarchyRefactoring(v, "pushDown"),
    ),
    // Implement / Override Methods: the server's code actions for them (jdtls "Override/Implement
    // Methods…", rust-analyzer "Implement missing members", TS "Implement interface"…).
    editorAction("code.implementMethods", "Implement Methods…", "Code", (v) =>
      runKindAction(v, "", {
        predicate: (action) => hasImplementMethodsId(action) || IMPLEMENT_TITLE.test(action.title),
        none: "Nothing to implement",
        label: "Implement Members",
        fallback: () => languageSemantics(docOf(v)?.language)?.implementMethods?.(v) ?? Promise.resolve(false),
      }),
    ),
    editorAction("code.overrideMethods", "Override Methods…", "Code", (v) =>
      runKindAction(v, "", {
        title: OVERRIDE_TITLE,
        none: "Nothing to override",
        label: "Override Members",
        fallback: async () => {
          const language = docOf(v)?.language;
          await ensureLanguageSemantics(language);
          return languageSemantics(language)?.overrideMethods?.(v) ?? false;
        },
      }),
    ),
    editorAction("code.expressionTypeInfo", "Expression Type Info", "View", expressionTypeInfo, {
      keywords: ["type of expression", "show type"],
    }),
    editorAction("code.showMacroExpansion", "Show Macro Expansion", "View", showMacroExpansion, {
      keywords: ["macro", "preprocessor", "#define", "expand"],
    }),
    {
      id: "editor.showHint",
      title: "Show Editor Hint",
      hidden: true,
      description: "Shows `{ text, tone? }` as a transient hint at the caret of the active editor.",
      run: ({ arg }) => {
        const view = activeEditor()?.view;
        const a = (arg ?? {}) as { text?: string; tone?: "info" | "warning" | "error"; data?: Record<string, string> };
        if (view && a.text) showHint(view, a.text, { tone: a.tone, data: a.data });
      },
    },
  ]);
}
