/**
 * PyCharm's Python "Show import popup": while the caret is on an unresolved name, a hint above it
 * asks whether to import it (`collections.OrderedDict? ⌥⏎`). Alt+Enter or a click adds the import,
 * or lists the candidates when there are several. The hint leaves the keyboard to the editor. It
 * waits until typing and diagnostics settle, stays out of comments, strings and import statements,
 * and goes away on any edit, caret move, blur, completion or rename.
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
import { shortcutLabel } from "@/platform/keymap";
import type { EditorDocContext } from "@/editor/api";
import { featureBackoff } from "./availability";
import { diagnosticsFor, subscribeDiagnostics } from "./diagnostics";
import { importFixes } from "./autoImport";
import { hideHint, showHint, shownHint } from "./hint";
import { withCommandEdit } from "./importsOnPaste";
import { inplaceSession } from "./inplaceRename";
import { actionsForDiagnostic, applyCodeAction } from "./intentions";
import { docOf, isUnavailable, lspRequest } from "./lsp";
import { caretAnchor, openPopup, useLspPopup, type ListPopupItem } from "./popupStore";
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
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 100) ?? syntaxTree(state);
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

interface ImportQuestion {
  /** The hint asking it; another hint in its place ends the question. */
  hint: object;
  accept: () => void;
}

/** The question each editor shows, for Alt+Enter. */
const questions = new WeakMap<EditorView, ImportQuestion>();

const asking = (view: EditorView): ImportQuestion | null => {
  const question = questions.get(view);
  return question && shownHint(view) === question.hint ? question : null;
};

/** Alt+Enter while the import hint shows: adds the import, or lists the candidates. */
export function acceptImportHint(view: EditorView): boolean {
  const question = asking(view);
  if (!question) return false;
  question.accept();
  return true;
}

/** `collections.OrderedDict`: the name with the module its first candidate imports from. */
function qualifiedName(fix: CodeAction, name: string): string {
  const source = importSourceOf(fix);
  return source && source !== name && !source.endsWith(`.${name}`) ? `${source}.${name}` : (source ?? name);
}

function hintContent(text: string, accept: () => void): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.tabIndex = -1;
  button.className = "cm-lsp-import-hint";
  button.textContent = text;
  const keys = shortcutLabel("code.showIntentions");
  if (keys) {
    const shortcut = document.createElement("span");
    shortcut.className = "cm-lsp-import-hint-keys";
    shortcut.textContent = keys;
    button.append(" ", shortcut);
  }
  // The caret stays in the editor.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", accept);
  return button;
}

const importPopupPlugin = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private unsubscribe: (() => void) | undefined;
    private shown = new Set<string>();
    private pendingKey: string | undefined;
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
      if (asking(u.view)) return;
      if (completion || renaming) return;
      const completionEnded = completionStatus(u.startState) !== null && !completion;
      if ((u.focusChanged && u.view.hasFocus) || completionEnded) this.schedule();
    }

    private schedule() {
      if (asking(this.view)) return;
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
      const question = asking(this.view);
      questions.delete(this.view);
      // An edit or a caret move removed the hint already; a view can't be changed while it updates.
      if (question)
        queueMicrotask(() => {
          if (shownHint(this.view) === question.hint) hideHint(this.view);
        });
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
        shownHint(view) === null &&
        !popupBackoff.active(context.doc)
      );
    }

    private async check() {
      const view = this.view;
      const context = docOf(view);
      const state = view.state;
      if (!context || !this.ready(context, state)) return;
      const head = state.selection.main.head;
      const diagnostic = unresolvedNameAt(diagnosticsFor(context.path), state.doc, head);
      if (!diagnostic) return;
      if (!importPopupAllowedAt(state, head)) return;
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
      if (!current() || !candidates.length) return;

      const ordered = preferredImportFixes(candidates, editorPrefs().autoImport.preferredImportStyle);
      const popupDoc = view.state.doc;
      this.shown.add(key);
      if (this.shown.size > MAX_SHOWN) this.shown.clear();
      const apply = (fix: CodeAction) => {
        if (view.dom.isConnected && view.state.doc === popupDoc && docOf(view) === context)
          void applyCodeAction(view, fix);
      };
      const accept = () => {
        questions.delete(view);
        hideHint(view);
        if (ordered.length === 1) apply(ordered[0]!);
        else
          openPopup({
            kind: "list",
            anchor: caretAnchor(view, head),
            title: tx("Import"),
            compact: true,
            items: ordered.map((fix, index): ListPopupItem => {
              // basedpyright titles a fix with the statement it adds, which names the module already.
              const statement = FROM_STATEMENT.test(fix.title) || IMPORT_STATEMENT.test(fix.title);
              const detail = statement ? null : importSourceOf(fix);
              return {
                id: `${index}:${fix.title}`,
                label: fix.title,
                ...(detail ? { detail } : {}),
                run: () => apply(fix),
              };
            }),
          });
      };
      clearTimeout(this.timer);
      this.timer = undefined;
      const { from, to } = rangeToOffsets(popupDoc, diagnostic.range);
      const name = qualifiedName(ordered[0]!, view.state.sliceDoc(from, to));
      const text = ordered.length > 1 ? tx`${name}? (multiple choices…)` : `${name}?`;
      showHint(view, () => hintContent(text, accept), { pos: from, timeout: null });
      questions.set(view, { hint: shownHint(view)!, accept });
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
