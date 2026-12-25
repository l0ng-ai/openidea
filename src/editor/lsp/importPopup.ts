/**
 * PyCharm's Python "Show import popup": while the caret is on an unresolved
 * name, the language server's import quick fixes are listed in a popup at the
 * caret; choosing one applies it. It waits until typing/diagnostics settle,
 * stays out of comments, strings and import statements, and dismisses on any
 * edit, caret move, blur, completion, rename or imports-on-paste popup.
 * "Add unambiguous imports on the fly" skips the caret line, so both can be on.
 */
import { completionStatus } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { commands, nextRequestId, type CodeAction, type Diagnostic } from "@/platform/ipc";
import { editorPrefs, type PreferredImportStyle } from "@/platform/editorSettings";
import { tx } from "@/platform/i18n";
import type { EditorDocContext } from "@/editor/api";
import { featureBackoff } from "./availability";
import { diagnosticsFor, subscribeDiagnostics } from "./diagnostics";
import { importFixes } from "./autoImport";
import { withCommandEdit } from "./importsOnPaste";
import { inplaceSession } from "./inplaceRename";
import { actionsForDiagnostic, applyCodeAction } from "./intentions";
import { docOf, isUnavailable, lspRequest } from "./lsp";
import { caretAnchor, closePopup, openPopup, useLspPopup, type ListPopupItem, type LspPopup } from "./popupStore";
import { comparePos, rangeToOffsets } from "./positions";
import { UNDEFINED_NAME } from "./semantic/python/createFromUsage";

const SHOW_DELAY_MS = 250;
const MAX_SHOWN = 500;
const UNRESOLVED_MESSAGE =
  /is not defined|undefined name|cannot find name|unresolved (?:name|reference)|used but not defined/i;
const SKIP_NODE = /^(?:Comment|String|FormatString|ContinuedString|ImportStatement)$/;
const COMMENT_LINE = /^\s*#/;
const IMPORT_LINE = /^\s*(?:import\b|from\s+\S*\s+import\b)/;
const FROM_STATEMENT = /^\s*from\s+([\w.]+)\s+import\b/;
const IMPORT_STATEMENT = /^\s*import\s+([\w.]+)/;
const popupBackoff = featureBackoff();

function rangeWithinDoc(doc: Text, d: Diagnostic): boolean {
  if (comparePos(d.range.start, d.range.end) > 0) return false;
  for (const pos of [d.range.start, d.range.end]) {
    if (pos.line < 0 || pos.line >= doc.lines || pos.col < 0 || pos.col > doc.line(pos.line + 1).length) return false;
  }
  return true;
}

/** A reported error for an unresolved Python name (basedpyright, Ruff, ty, pyrefly). */
export function isUnresolvedNameDiagnostic(d: Diagnostic): boolean {
  return (
    d.severity === "error" && !d.unnecessary && (UNDEFINED_NAME.has(d.code ?? "") || UNRESOLVED_MESSAGE.test(d.message))
  );
}

/** The unresolved-name error diagnostic under `pos`, preferring the narrowest range. */
export function unresolvedNameAt(diagnostics: readonly Diagnostic[], doc: Text, pos: number): Diagnostic | null {
  let found: Diagnostic | null = null;
  let span = Number.POSITIVE_INFINITY;
  for (const d of diagnostics) {
    if (!isUnresolvedNameDiagnostic(d) || !rangeWithinDoc(doc, d)) continue;
    const { from, to } = rangeToOffsets(doc, d.range);
    if (pos < from || pos > to) continue;
    if (to - from < span) {
      found = d;
      span = to - from;
    }
  }
  return found;
}

/** Identity of a diagnostic across publications, for the shown-once guard. */
export function importPopupDiagnosticKey(d: Diagnostic): string {
  const { start, end } = d.range;
  return [start.line, start.col, end.line, end.col, d.code ?? "", d.message].join(":");
}

/** False for the caret in a comment, string literal or import statement. */
export function importPopupAllowedAt(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos).text;
  if (COMMENT_LINE.test(line) || IMPORT_LINE.test(line)) return false;
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  if (tree.length === 0 && state.doc.length > 0) return true;
  for (const node of [tree.resolveInner(pos, -1), tree.resolveInner(pos, 1)]) {
    for (let n: SyntaxNode | null = node; n; n = n.parent) if (SKIP_NODE.test(n.name)) return false;
  }
  return true;
}

/** The import statement style an action produces, from its edits or its title. */
export function importStyleOf(action: CodeAction): PreferredImportStyle | null {
  const files = action.edit?.files ?? [];
  for (const file of files) {
    if (file.kind !== "edit") continue;
    for (const edit of file.edits) {
      for (const line of edit.new_text.split(/\r?\n/)) {
        if (FROM_STATEMENT.test(line)) return "from";
        if (IMPORT_STATEMENT.test(line)) return "import";
      }
    }
  }
  if (/\bfrom\s+['"`][^'"`]+['"`]\s*$/i.test(action.title) || /\bfrom\s+[\w.]+\s+import\b/i.test(action.title))
    return "from";
  if (/^import\s+[\w.]+$/i.test(action.title.trim()) || /\bimport\s+['"`][\w]+\.[\w.]+['"`]\s*$/i.test(action.title))
    return "import";
  return null;
}

/** The module an import fix imports from, for the popup's trailing column. */
export function importSourceOf(action: CodeAction): string | null {
  const fromTitle =
    /\bfrom\s+['"`]([^'"`]+)['"`]/i.exec(action.title)?.[1] ?? /\bfrom\s+([\w.]+)\s+import\b/i.exec(action.title)?.[1];
  if (fromTitle) return fromTitle;
  const parenthesized = /\bimport\s+['"`][^'"`]+['"`]\s*\(([^)]+)\)/i.exec(action.title)?.[1];
  if (parenthesized) return parenthesized;
  for (const file of action.edit?.files ?? []) {
    if (file.kind !== "edit") continue;
    for (const edit of file.edits) {
      for (const line of edit.new_text.split(/\r?\n/)) {
        const match = FROM_STATEMENT.exec(line) ?? IMPORT_STATEMENT.exec(line);
        if (match) return match[1]!;
      }
    }
  }
  return /\bimport\s+['"`]([\w.]+)['"`]\s*$/i.exec(action.title)?.[1] ?? null;
}

/** Rank the preferred style first when candidates offer both; keep server order otherwise. */
export function preferredImportFixes(actions: readonly CodeAction[], style: PreferredImportStyle): CodeAction[] {
  const preferred: CodeAction[] = [];
  const rest: CodeAction[] = [];
  for (const action of actions) (importStyleOf(action) === style ? preferred : rest).push(action);
  return [...preferred, ...rest];
}

interface ActivePopup {
  popup: Extract<LspPopup, { kind: "list" }>;
  context: EditorDocContext;
}

const importPopupPlugin = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private unsubscribe: (() => void) | undefined;
    private shown = new Set<string>();
    private pendingKey: string | undefined;
    private active: ActivePopup | undefined;
    private generation = 0;
    private cancelRequest: (() => void) | undefined;

    constructor(private view: EditorView) {
      const context = docOf(view);
      if (context) this.unsubscribe = subscribeDiagnostics(context.path, () => this.schedule());
      if (context && diagnosticsFor(context.path).length) this.schedule();
    }

    update(u: ViewUpdate) {
      const lost = u.docChanged || u.selectionSet || (u.focusChanged && !u.view.hasFocus);
      const completion = completionStatus(u.state) !== null;
      const renaming = inplaceSession(u.state) !== null;
      const off = !editorPrefs().autoImport.showImportPopup;
      if (lost || completion || renaming || off) {
        this.dismiss();
        if (lost || off) return;
      }
      if (this.active) return;
      if (u.docChanged || u.selectionSet) return;
      if (completion || renaming) return;
      const completionEnded = completionStatus(u.startState) !== null && !completion;
      if ((u.focusChanged && u.view.hasFocus) || completionEnded) this.schedule();
    }

    private schedule() {
      if (this.active) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.check();
      }, SHOW_DELAY_MS);
    }

    private dismiss() {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.generation++;
      this.pendingKey = undefined;
      this.cancelRequest?.();
      this.cancelRequest = undefined;
      const active = this.active;
      this.active = undefined;
      if (active && useLspPopup.getState().popup === active.popup) closePopup();
    }

    private ready(context: EditorDocContext, state: EditorState): boolean {
      const view = this.view;
      return (
        editorPrefs().autoImport.showImportPopup &&
        context.language === "python" &&
        !context.readOnly &&
        !context.virtual &&
        view.dom.isConnected &&
        view.hasFocus &&
        !state.readOnly &&
        state.selection.ranges.length === 1 &&
        state.selection.main.empty &&
        completionStatus(state) === null &&
        inplaceSession(state) === null &&
        useLspPopup.getState().popup === null &&
        !popupBackoff.active(context.doc)
      );
    }

    private async check() {
      const view = this.view;
      const context = docOf(view);
      const state = view.state;
      if (!context || !this.ready(context, state)) return;
      const head = state.selection.main.head;
      if (!importPopupAllowedAt(state, head)) return;
      const diagnostic = unresolvedNameAt(diagnosticsFor(context.path), state.doc, head);
      if (!diagnostic) return;
      const key = importPopupDiagnosticKey(diagnostic);
      if (this.shown.has(key) || this.pendingKey === key) return;

      this.pendingKey = key;
      const token = ++this.generation;
      const stateDoc = state.doc;
      const clearPending = () => {
        if (this.generation === token) this.pendingKey = undefined;
      };
      const current = () =>
        token === this.generation &&
        view.state.doc === stateDoc &&
        docOf(view) === context &&
        this.ready(context, view.state);

      const request = nextRequestId();
      const cancel = () => void commands.cancelRequest(request).catch(() => {});
      this.cancelRequest = cancel;
      let actions: CodeAction[];
      try {
        const result = await lspRequest(
          () => commands.lspCodeActionQuery(request, context.doc, diagnostic.range, ["quickfix"]),
          current,
        );
        actions = result.actions;
      } catch (e) {
        if (isUnavailable(e)) popupBackoff.mark(context.doc);
        clearPending();
        return;
      } finally {
        if (this.cancelRequest === cancel) this.cancelRequest = undefined;
      }
      if (!current()) {
        clearPending();
        return;
      }

      const candidates: CodeAction[] = [];
      try {
        for (const candidate of importFixes(actionsForDiagnostic(actions, diagnostic))) {
          if (!current()) {
            clearPending();
            return;
          }
          let fix = withCommandEdit(candidate, context.path);
          if (!fix.edit && (!fix.command || fix.data != null)) {
            // oxlint-disable-next-line no-await-in-loop -- resolves lazy fixes before ranking the candidates
            fix = await lspRequest(() => commands.lspResolveCodeAction(context.doc, fix), current);
          }
          if (!current()) {
            clearPending();
            return;
          }
          fix = withCommandEdit(fix, context.path);
          if (!importFixes([fix]).length || (!fix.edit && !fix.command)) continue;
          const signature = JSON.stringify([fix.title, fix.edit ?? fix.command]);
          if (candidates.some((a) => JSON.stringify([a.title, a.edit ?? a.command]) === signature)) continue;
          candidates.push(fix);
        }
      } catch (e) {
        if (isUnavailable(e)) popupBackoff.mark(context.doc);
        clearPending();
        return;
      }
      clearPending();
      if (!current() || !candidates.length || useLspPopup.getState().popup) return;

      const ordered = preferredImportFixes(candidates, editorPrefs().autoImport.preferredImportStyle);
      const popupDoc = view.state.doc;
      this.shown.add(key);
      if (this.shown.size > MAX_SHOWN) this.shown.clear();
      const items: ListPopupItem[] = ordered.map((fix, index) => {
        const detail = importSourceOf(fix);
        return {
          id: `${index}:${fix.title}`,
          label: fix.title,
          ...(detail ? { detail } : {}),
          quickFix: true,
          errorFix: true,
          run: () => {
            if (view.dom.isConnected && view.state.doc === popupDoc && docOf(view) === context)
              void applyCodeAction(view, fix);
          },
        };
      });
      clearTimeout(this.timer);
      this.timer = undefined;
      const popup: Extract<LspPopup, { kind: "list" }> = {
        kind: "list",
        anchor: caretAnchor(view, head),
        title: tx("Import"),
        items,
        onClose: () => {
          if (this.active?.popup === popup) this.active = undefined;
        },
      };
      this.active = { popup, context };
      openPopup(popup);
    }

    destroy() {
      this.dismiss();
      this.unsubscribe?.();
    }
  },
);

export function importPopupExtension() {
  return importPopupPlugin;
}
