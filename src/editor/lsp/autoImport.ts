/**
 * Settings › Editor › General › Auto Import, on top of LSP code actions:
 *  - "Add unambiguous imports on the fly": an unresolved reference whose quick
 *    fixes contain exactly one import action gets it applied;
 *  - "Optimize imports on the fly": `source.organizeImports` runs once the file
 *    has no errors, unless its edit touches the caret line. Text put back by a
 *    rollback, undo or reload from disk stays as it was until the next edit.
 * Both wait until typing pauses and never act on the caret line.
 */
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { commands, type CodeAction, type Diagnostic } from "@/platform/ipc";
import { restoredChange, restoresVcsText } from "@/editor/api";
import { editorPrefs } from "@/platform/editorSettings";
import { docOf, isUnavailable, lspRequest } from "./lsp";
import { diagnosticsFor, subscribeDiagnostics } from "./diagnostics";
import { actionsForDiagnostic, applyCodeAction } from "./intentions";
import { offsetsToRange, rangeToOffsets } from "./positions";
import { featureBackoff } from "./availability";

const IDLE_MS = 1500;
/**
 * C#'s add-import fix: Roslyn (csharp-ls) titles it with the directive itself,
 * `using UnityEngine.SceneManagement;`, never with the word "import".
 */
export const CSHARP_USING_FIX = /^using (?:static )?[\w.]+;$/;
/** java-analyzer's add-import fix in Chinese UI: `导入` or `匯入 java.util.List` (`Import java.util.List` in English). */
export const LOCALIZED_IMPORT_FIX = /^(?:导入|匯入)\s/;
const IMPORT_TITLE = /\bimport\b/i;
const IMPORT_FIX =
  /^(?:(?:add|insert|update) (?:an? )?import\b|import\b|from\s+[\w.]+\s+import\b|add .+ to (?:an? )?existing import\b)/i;
const importBackoff = featureBackoff();

/** The enabled import quick fixes among `actions` (several when a name is ambiguous). */
export function importFixes(actions: readonly CodeAction[]): CodeAction[] {
  return actions.filter(
    (a) =>
      a.disabledReason == null &&
      (!a.kind || a.kind === "quickfix" || a.kind.startsWith("quickfix.")) &&
      (IMPORT_FIX.test(a.title) || CSHARP_USING_FIX.test(a.title) || LOCALIZED_IMPORT_FIX.test(a.title)) &&
      !/^import (?:all|missing)\b/i.test(a.title),
  );
}

/** The single import fix among `actions`, if exactly one exists. */
export function unambiguousImport(actions: readonly CodeAction[]): CodeAction | null {
  const imports = actions.filter(
    (a) =>
      !a.disabledReason &&
      (IMPORT_TITLE.test(a.title) || CSHARP_USING_FIX.test(a.title) || LOCALIZED_IMPORT_FIX.test(a.title)) &&
      (!a.kind || a.kind.startsWith("quickfix")),
  );
  return imports.length === 1 ? imports[0]! : null;
}

/**
 * An organize-imports action the on-the-fly path can inspect.
 * java-analyzer (and other servers) often return a lazy action with `data` and
 * no `edit`; the workspace edit is only available after `codeAction/resolve`.
 * Command-palette and optimize-on-save already resolve through
 * `runInteractiveCodeAction` / `lspApplyCodeAction`.
 */
export async function readyOrganizeImportsAction(
  actions: readonly CodeAction[],
  resolve: (action: CodeAction) => Promise<CodeAction>,
): Promise<CodeAction | undefined> {
  const action = actions.find((a) => a.kind?.startsWith("source.organizeImports") && !a.disabledReason);
  if (!action) return undefined;
  if (action.edit) return action;
  if (action.data == null) return undefined;
  const resolved = await resolve(action);
  return resolved.edit && !resolved.disabledReason ? resolved : undefined;
}

/** Whether a workspace edit for `path` touches 0-based `line`. */
export function editTouchesLine(action: CodeAction, path: string, line: number): boolean {
  for (const f of action.edit?.files ?? []) {
    if (f.kind !== "edit" || f.path !== path) continue;
    if (f.edits.some((e) => e.range.start.line <= line && line <= e.range.end.line)) return true;
  }
  return false;
}

const autoImportPlugin = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private unsubscribe: (() => void) | undefined;
    private tried = new Set<string>();
    private dirty = false;
    private running = false;

    constructor(private view: EditorView) {
      const doc = docOf(view);
      if (doc) this.unsubscribe = subscribeDiagnostics(doc.path, () => this.schedule());
    }

    update(u: ViewUpdate) {
      if (u.docChanged) {
        for (const tr of u.transactions)
          if (tr.docChanged) this.dirty = !tr.annotation(restoredChange) && !restoresVcsText(tr);
        this.schedule();
      }
    }

    private schedule() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.run(), IDLE_MS);
    }

    private async run() {
      const prefs = editorPrefs().autoImport;
      const view = this.view;
      const doc = docOf(view);
      if ((!prefs.addUnambiguous && !prefs.optimizeOnTheFly) || this.running || !doc || doc.readOnly) return;
      if (!view.dom.isConnected || !view.hasFocus || importBackoff.active(doc.doc)) return;
      this.running = true;
      try {
        const caretLine = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
        const errors = diagnosticsFor(doc.path).filter((d) => d.severity === "error");
        if (prefs.addUnambiguous) await this.addImports(errors, caretLine);
        if (prefs.optimizeOnTheFly && this.dirty && !diagnosticsFor(doc.path).some((d) => d.severity === "error")) {
          this.dirty = false;
          await this.optimize(caretLine);
        }
      } catch (e) {
        // Servers without these code actions: nothing to do.
        if (isUnavailable(e)) importBackoff.mark(doc.doc);
      } finally {
        this.running = false;
      }
    }

    private async addImports(errors: Diagnostic[], caretLine: number) {
      const doc = docOf(this.view)!;
      for (const d of errors.slice(0, 8)) {
        if (d.range.start.line <= caretLine && caretLine <= d.range.end.line) continue;
        const key = `${d.range.start.line}:${d.range.start.col}:${d.message}`;
        if (this.tried.has(key)) continue;
        this.tried.add(key);
        // oxlint-disable-next-line no-await-in-loop -- stops at the first usable fix; later diagnostics are only tried if this one has none
        const actions = await lspRequest(() => commands.lspCodeActions(doc.doc, d.range, ["quickfix"]));
        const fix = unambiguousImport(actionsForDiagnostic(actions, d));
        if (fix && !editTouchesLine(fix, doc.path, caretLine)) {
          // oxlint-disable-next-line no-await-in-loop -- applying an edit invalidates the remaining diagnostics' ranges
          await applyCodeAction(this.view, fix);
          return;
        }
      }
      if (this.tried.size > 500) this.tried.clear();
    }

    private async optimize(caretLine: number) {
      const view = this.view;
      const doc = docOf(view)!;
      const range = offsetsToRange(view.state.doc, 0, view.state.doc.length);
      const actions = await lspRequest(() => commands.lspCodeActions(doc.doc, range, ["source.organizeImports"]));
      const action = await readyOrganizeImportsAction(actions, (a) =>
        lspRequest(() => commands.lspResolveCodeAction(doc.doc, a)),
      );
      if (!action || editTouchesLine(action, doc.path, caretLine)) return;
      const edits = action.edit!.files.flatMap((f) => (f.kind === "edit" && f.path === doc.path ? f.edits : []));
      const noop = edits.every((e) => {
        const { from, to } = rangeToOffsets(view.state.doc, e.range);
        return view.state.sliceDoc(from, to) === e.new_text;
      });
      if (!noop) await applyCodeAction(view, action);
    }

    destroy() {
      clearTimeout(this.timer);
      this.unsubscribe?.();
    }
  },
);

export function autoImportExtension() {
  return autoImportPlugin;
}
