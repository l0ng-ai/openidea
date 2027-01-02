/**
 * Code completion backed by `lsp_completion`, rendered in IDEA's style: mono
 * rows with a kind letter, the label with the matched prefix emphasised, the
 * label detail, the type right-aligned and a footer hint bar. ↵ inserts, ⇥
 * replaces the rest of the identifier, documentation resolves lazily into the
 * side panel. Without a language server the editor's language-data sources
 * (keywords, local words) are used instead.
 */
import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completeFromList,
  CompletionContext,
  completionStatus,
  currentCompletions,
  moveCompletionSelection,
  pickedCompletion,
  selectedCompletion,
  selectedCompletionIndex,
  startCompletion,
  type Completion,
  type CompletionInfo,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { Channel } from "@tauri-apps/api/core";
import { syntaxTree } from "@codemirror/language";
import {
  ChangeSet,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  type Text,
} from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import {
  EditorView,
  ViewPlugin,
  getTooltip,
  keymap,
  repositionTooltips,
  showTooltip,
  type Rect,
  type ViewUpdate,
} from "@codemirror/view";
import {
  call,
  commands,
  isTauri,
  nextRequestId,
  type CompletionItem,
  type Markup,
  type RequestId,
  type SymbolMatch,
} from "@/platform/ipc";
import { getContext, setContext } from "@/platform/context";
import { bindingsFor } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { currentRoots } from "@/platform/projectRoots";
import { projectSymbolItems } from "./projectSymbols";
import {
  completionSymbolKind,
  identifierEnd,
  toCmCompletion,
  followsDeclaredTriggers,
  triggerCharacter,
  typeColumnText,
  withoutDuplicates,
} from "./completionItems";
import { applySnippet } from "@/editor/core/cm/linkedSnippet";
import { lspSnippetToCm, lspSnippetToPlainWithCaret, snippetVariables } from "./snippet";
import {
  buildFStringVirtualRequestFromDoc,
  pythonFStringOccurrenceInState,
  type FStringVirtualRequest,
} from "./fstringCompletion";
import { docOf, isUnavailable, lspDoc, lspRequest, reportLspError } from "./lsp";
import { offsetToPos, posToOffset, textEditsToChanges } from "./positions";
import { isEmptyMarkup, renderCode, renderMarkup } from "./markdown";
import { selectableText } from "@/ui/selectableText";
import { wordMatch } from "@/ui/match";
import { iconNode } from "@/ui/iconNode";
import { parameterInfoOrLeave, triggerSignatureHelp } from "./signature";
import { featureBackoff } from "./availability";
import { pathCompletionSource, pathContext, pathLike } from "./fileReferences";
import { cssVariablePrefixAt, cssVariableSource, type VariableOption } from "./cssVariables";
import { sassMemberSource } from "./sassMembers";
import { javaDeclarationAt, variableNameSource } from "./variableNames";
import { editorPrefs } from "@/platform/editorSettings";
import { tx } from "@/platform/i18n";
import { showHint } from "./hint";
import { inplaceRenameActive } from "./inplaceRename";
import { languageSemantics } from "./semantic";
import { remoteChange } from "@/editor/api";
import { tooltipBounds } from "@/editor/core/cm/setup";
import { completionLabelOffset } from "./theme";
import { expectedFromSignature, expectedFromText, mentionedNames, smartItems } from "./smartCompletion";
import { pythonInheritanceGraph } from "@/editor/navigation/inheritanceGraph";
import { charAround } from "@/platform/codePoints";

interface RequestContext {
  doc: number;
  path: string;
  /** Display mode for rendering code (`Java`). */
  language: string | null;
  /** Language id (`java`) for language-specific edits. */
  languageId?: string;
  /** Caret offset and document at request time; item ranges refer to these. */
  pos: number;
  text: Text;
  /** Completion inside a plain Python string, which becomes an f-string when accepted. */
  fstring?: FStringVirtualRequest["info"];
}

/** A completion option with the backend's declaration distance, for the relevance order. */
export interface NearestCompletion extends Completion {
  distance?: number;
}

interface LspCompletion extends NearestCompletion {
  lsp: CompletionItem;
  req: RequestContext;
  resolved?: CompletionItem;
}

const isLsp = (c: Completion): c is LspCompletion => "lsp" in c;

// ---------------------------------------------------------------------------
// Resolve (documentation, lazily computed edits)

const resolving = new WeakMap<CompletionItem, Promise<CompletionItem>>();
/** Items whose resolve has answered, for accepting them synchronously. */
const resolvedItems = new WeakMap<CompletionItem, CompletionItem>();

function resolveItem(doc: number, item: CompletionItem): Promise<CompletionItem> {
  if (item.data == null && !isEmptyMarkup(item.documentation)) return Promise.resolve(item);
  let p = resolving.get(item);
  if (!p) {
    p = lspRequest(() => commands.lspResolveCompletion(doc, item)).then(
      (r) => {
        if (isEmptyMarkup(r.documentation) && !isEmptyMarkup(item.documentation))
          r = { ...r, documentation: item.documentation };
        resolvedItems.set(item, r);
        return r;
      },
      () => item,
    );
    resolving.set(item, p);
  }
  return p;
}

/**
 * Resolves the selected lookup item ahead of acceptance: some servers compute
 * its extra edits (rust-analyzer's `use` import) only on resolve, against the
 * text as it was, so resolving after the insertion finds nothing.
 */
const prefetchResolve = ViewPlugin.fromClass(
  class {
    private last: Completion | null = null;
    update(u: ViewUpdate) {
      const c = selectedCompletion(u.state);
      if (c === this.last) return;
      this.last = c;
      if (c && isLsp(c) && c.lsp.data != null && !c.lsp.additionalEdits.length) void resolveItem(c.req.doc, c.lsp);
    }
  },
);

/**
 * F1 in the lookup (IDEA's documentation popup next to the lookup): docs then
 * follow the selection until the lookup closes. Without the auto-popup setting
 * the info panel waits for this.
 */
let docsRequested = false;
const docWaiters = new Set<() => void>();

function renderInfo(c: LspCompletion): Promise<CompletionInfo> {
  const prefs = editorPrefs().completion;
  if (!prefs.showDocumentation && !docsRequested)
    return new Promise((resolve) => {
      const show = () => {
        docWaiters.delete(show);
        resolve(buildInfo(c, 0));
      };
      docWaiters.add(show);
    });
  return buildInfo(c, docsRequested ? 0 : Math.max(0, prefs.documentationDelay));
}

function buildInfo(c: LspCompletion, delay: number): Promise<CompletionInfo> {
  const wait = delay ? new Promise<void>((r) => setTimeout(r, delay)) : Promise.resolve();
  return Promise.all([resolveItem(c.req.doc, c.lsp), wait]).then(([item]) => {
    c.resolved = item;
    const hasDoc = !isEmptyMarkup(item.documentation);
    if (!hasDoc && !item.detail) return null;
    const dom = document.createElement("div");
    dom.className = `cm-lsp-completion-doc ${selectableText}`;
    if (item.detail) dom.appendChild(renderCode(item.detail, c.req.language, "cm-lsp-code cm-lsp-doc-signature"));
    if (hasDoc) dom.appendChild(renderMarkup(item.documentation!, c.req.language));
    return dom;
  });
}

function resetLookupDocs() {
  docsRequested = false;
  docWaiters.clear();
}

const DOC_MIN_WIDTH = 220;
const DOC_MAX_WIDTH = 440;
const DOC_MAX_HEIGHT = 320;
const DOC_GAP = 6;

/**
 * Places the documentation beside the lookup, on whichever side has more room,
 * with the two popups' top edges aligned. Room is measured to the window's
 * edges, so a narrow editor still has space for a readable pane; when even the
 * window is too narrow, the pane keeps a readable width rather than covering the
 * options.
 */
export function positionCompletionInfo(
  _view: EditorView,
  list: Rect,
  _option: Rect,
  _info: Rect,
  space: Rect,
): { style: string; class: string } {
  const windowWidth = document.documentElement.clientWidth;
  const rightRoom = windowWidth - list.right - DOC_GAP;
  const leftRoom = list.left - DOC_GAP;
  const side = rightRoom >= leftRoom ? "right" : "left";
  const room = side === "right" ? rightRoom : leftRoom;
  const width = Math.max(DOC_MIN_WIDTH, Math.min(DOC_MAX_WIDTH, room));
  return {
    class: `cm-completionInfo-${side}`,
    style: [
      "top: 0",
      // `left`/`right` names the side the pane sits on; the offset goes on the opposite edge.
      `${side === "right" ? "left" : "right"}: calc(100% + ${DOC_GAP}px)`,
      `max-width: ${width}px`,
      `max-height: ${Math.min(DOC_MAX_HEIGHT, space.bottom - list.top)}px`,
    ].join("; "),
  };
}

/**
 * F1 while the lookup is open: shows the selected item's docs beside it
 * (`shown`), or reports that they are already showing (`showing`) so the
 * caller can open them focused instead. `none` without an open lookup.
 */
export function showLookupDocs(view: EditorView): "shown" | "showing" | "none" {
  if (completionStatus(view.state) !== "active" || !selectedCompletion(view.state)) return "none";
  if (docsRequested || editorPrefs().completion.showDocumentation) return "showing";
  docsRequested = true;
  for (const show of [...docWaiters]) show();
  return "shown";
}

/** Documentation of the selected lookup item as markup (detail as a code block), or null. */
export async function selectedLookupDoc(view: EditorView): Promise<{ markup: Markup; language: string | null } | null> {
  const c = selectedCompletion(view.state);
  if (!c || !isLsp(c)) return null;
  const item = await resolveItem(c.req.doc, c.lsp);
  const parts: string[] = [];
  if (item.detail) parts.push("```" + (c.req.language ?? "") + "\n" + item.detail + "\n```");
  if (!isEmptyMarkup(item.documentation)) parts.push(item.documentation!.value);
  return parts.length ? { markup: { kind: "markdown", value: parts.join("\n\n") }, language: c.req.language } : null;
}

// ---------------------------------------------------------------------------
// Apply

/** Set by the ⇥ binding for the duration of `acceptCompletion`. */
let replaceMode = false;

function applyLsp(view: EditorView, completion: Completion, from: number, to: number) {
  applyLspCompletion(view, completion, from, to, replaceMode ? "replace" : "insert");
}

/** A Java method reference takes a name even when JDT supplies a call snippet. */
function javaReferenceName(
  item: CompletionItem,
  language: string | undefined,
  state: EditorState,
  from: number,
): string | undefined {
  if (language !== "java" || item.kind !== "method" || !javaReferenceSite(state, from)) return;
  const text = item.isSnippet ? lspSnippetToPlainWithCaret(item.insertText).text : item.insertText;
  // Character.isJavaIdentifierStart/Part also accept currency and connector characters.
  const name =
    // oxlint-disable-next-line no-control-regex -- Java permits identifier-ignorable controls after the first character.
    /^([\p{L}\p{Nl}\p{Sc}\p{Pc}][\p{L}\p{Nl}\p{Sc}\p{Pc}\p{Nd}\p{Mc}\p{Mn}\p{Cf}\x00-\x08\x0e-\x1b\x7f-\x9f]*)(?:\([^]*\))?$/u;
  return name.exec(text)?.[1];
}

function javaReferenceSite(state: EditorState, from: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, -1); node; node = node.parent) {
    if (node.name !== "MethodReference") continue;
    const qualifier = node.getChild("TypeArguments") ?? node.firstChild;
    if (qualifier && from >= qualifier.to) return true;
  }
  // The tree can be incomplete or still loading when completion is accepted.
  const { doc } = state;
  let line = doc.lineAt(from);
  let before = line.text.slice(0, from - line.from);
  while (!before.trim() && line.number > 1) {
    line = doc.line(line.number - 1);
    before = line.text;
  }
  return before.trimEnd().endsWith("::");
}

function completionInsertText(
  item: CompletionItem,
  language: string | undefined,
  doc: Text,
  from: number,
  to: number,
): string {
  const { insertText } = item;
  if (language === "java" && item.kind === "keyword" && JUMP_KEYWORDS.has(insertText))
    return insertText + javaJumpTail(doc, from, to);
  // JDT LS can append a space to a bare annotation name. It is useful only as a separator.
  if (language !== "java" || item.kind !== "interface" || insertText !== `${item.label} `) return insertText;
  const line = doc.lineAt(from);
  const before = line.text.slice(0, from - line.from);
  const after = doc.sliceString(to, to + 2);
  if (!/@(?:[\p{L}\p{N}\p{M}_$]+\.)*$/u.test(before) || identifierEnd(after, 0) > 0) return insertText;
  return item.label;
}

const JUMP_KEYWORDS = new Set(["break", "continue"]);
const LABEL =
  /[\n;{}]\s*(?!case\b|default\b)[\p{L}_$][\p{L}\p{N}_$]*\s*:\s*(?:for|while|do|switch)?\s*(?:\([^]*\))?\s*$/u;
/** How far back the enclosing statements are looked for. */
const LABEL_SCAN = 20_000;

/**
 * What follows a completed `break` / `continue` in Java (#7358), as in IDEA: `;`, or a space for
 * the label inside a labeled statement; nothing when the line already goes on (`break;`, `break outer`).
 */
function javaJumpTail(doc: Text, from: number, to: number): string {
  const after = doc.sliceString(to, doc.lineAt(to).to);
  if (/^\s*[;\p{L}\p{N}_$]/u.test(after)) return "";
  return insideLabeledStatement(doc, from) ? " " : ";";
}

/** Whether a block enclosing `pos` is a labeled statement's (`outer: for (…) {`); comments and strings are not skipped. */
function insideLabeledStatement(doc: Text, pos: number): boolean {
  const start = Math.max(0, pos - LABEL_SCAN);
  const text = doc.sliceString(start, pos);
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth > 0) depth--;
      else if (LABEL.test("\n" + text.slice(Math.max(0, i - 400), i))) return true;
    }
  }
  return false;
}

/** Documents of recent states, oldest first, each with the changes that lead to the next one. */
const HISTORY = 64;
export const recentChanges = StateField.define<readonly { doc: Text; changes: ChangeSet }[]>({
  create: () => [],
  update(value, tr) {
    if (!tr.docChanged) return value;
    return [...value.slice(1 - HISTORY), { doc: tr.startState.doc, changes: tr.changes }];
  },
});

/** The changes from `doc` (an earlier document of this editor) to the current one, or null when unknown. */
export function changesSince(state: EditorState, doc: Text): ChangeSet | null {
  if (doc === state.doc) return ChangeSet.empty(doc.length);
  const history = state.field(recentChanges, false) ?? [];
  const from = history.findIndex((h) => h.doc === doc);
  if (from < 0) return null;
  return history.slice(from + 1).reduce((all, h) => all.compose(h.changes), history[from]!.changes);
}

/** Changes are applied in one transaction; keep them in document order for `state.changes`. */
function sortChanges<T extends { from: number; to: number }>(changes: T[]): T[] {
  return changes.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** ↵ (`insert`) or ⇥ (`replace`: also overwrites the rest of the identifier). */
export function applyLspCompletion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  mode: "insert" | "replace",
) {
  if (!isLsp(completion)) return;
  const { req } = completion;
  const item = completion.resolved ?? resolvedItems.get(completion.lsp) ?? completion.lsp;
  const state = view.state;
  const delta = to - req.pos;
  // Edits since the request, wherever they are (an import added above, text typed at the caret);
  // without the history, everything typed since is taken to be at the caret.
  const since = changesSince(state, req.text);
  const mapOld = (offset: number, assoc = 1) =>
    since
      ? since.mapPos(Math.min(offset, req.text.length), assoc)
      : Math.max(
          0,
          Math.min(state.doc.length, offset < req.pos || (offset === req.pos && assoc < 0) ? offset : offset + delta),
        );

  let start = from;
  let end = to;
  if (item.replaceRange) {
    // An edit requested just after a trigger must include the prefix typed since then.
    start = Math.min(mapOld(posToOffset(req.text, item.replaceRange.start), -1), to);
    end = Math.max(mapOld(posToOffset(req.text, item.replaceRange.end)), to);
  }
  if (mode === "replace") {
    if (item.replaceRangeTab) end = Math.max(end, mapOld(posToOffset(req.text, item.replaceRangeTab.end)));
    else {
      const line = state.doc.lineAt(end);
      end = line.from + identifierEnd(line.text, end - line.from);
    }
  }

  const extra = textEditsToChanges(req.text, item.additionalEdits)
    // A replaced range ending at the caret (a postfix template removes `expr.`) stays before what was typed since.
    .map((c) => ({ from: mapOld(c.from), to: mapOld(c.to, c.to > c.from ? -1 : 1), insert: c.insert }))
    .filter((c) => c.to <= start || c.from >= end);

  const fstringChanges: { from: number; to: number; insert: string }[] = [];
  let fstringCloseAt: number | null = null;
  if (req.fstring) {
    const prefixFrom = mapOld(req.fstring.prefixFrom, -1);
    const prefixTo = mapOld(req.fstring.prefixTo, 1);
    if (state.sliceDoc(prefixFrom, prefixTo) !== req.fstring.insertPrefix)
      fstringChanges.push({ from: prefixFrom, to: prefixTo, insert: req.fstring.insertPrefix });
    for (const brace of req.fstring.textBraces) {
      const after = mapOld(brace) + 1;
      fstringChanges.push({ from: after, to: after, insert: state.sliceDoc(after - 1, after) });
    }
    if (req.fstring.closeAt !== null) fstringCloseAt = mapOld(req.fstring.closeAt, 1);
  }

  const reference = javaReferenceName(item, req.languageId, state, start);
  const hintsCommand = item.command?.command === "editor.action.triggerParameterHints";
  const atCarets = req.fstring ? false : applyAtCarets(view, completion, item, start, end, extra);
  if (atCarets) {
    if (item === completion.lsp && !item.additionalEdits.length && item.data != null)
      void applyLateEdits(view, completion, start);
    if (reference === undefined || !hintsCommand) runCommand(view, item, atCarets === true ? [] : atCarets);
    return;
  }

  const insertText = reference ?? completionInsertText(item, req.languageId, state.doc, start, end);
  let insertedParens: ReturnType<typeof callParens> = null;
  let bareCall: number | null = null;
  if (insertsSnippet(item) && reference === undefined) {
    if (req.fstring) {
      // The conversion edits and the snippet must be one transaction (one undo step); like snippets
      // at several carets, insert its plain text at the first stop.
      const plain = lspSnippetToPlainWithCaret(insertText, snippetVariables(req.path));
      let text = plain.text;
      let caretOffset = plain.caret;
      const closeChanges = [...fstringChanges];
      if (fstringCloseAt !== null) {
        if (fstringCloseAt <= end) {
          text += "}";
          if (caretOffset === plain.text.length) caretOffset++;
        } else closeChanges.push({ from: fstringCloseAt, to: fstringCloseAt, insert: "}" });
      }
      const changes = state.changes([
        ...sortChanges([...extra, ...closeChanges, { from: start, to: end, insert: text }]),
      ]);
      const caret = changes.mapPos(start, -1) + caretOffset;
      view.dispatch({
        changes,
        selection: EditorSelection.cursor(caret),
        userEvent: "input.complete",
        annotations: pickedCompletion.of(completion),
        scrollIntoView: true,
      });
    } else {
      if (extra.length) {
        const tr = state.update({ changes: extra, userEvent: "input.complete" });
        view.dispatch(tr);
        start = tr.changes.mapPos(start, 1);
        end = tr.changes.mapPos(end, 1);
      }
      const source = lspSnippetToCm(insertText, snippetVariables(req.path));
      applySnippet(view, [{ from: start, to: end, snippet: source }], completion);
      // A call snippet without a stop (`ArrayList<>()`): the caret goes inside until
      // signature help says there is nothing to pass.
      const head = view.state.selection.main.head;
      if (
        editorPrefs().completion.insertParentheses &&
        CALLABLE.has(item.kind ?? "") &&
        /\(\)$/.test(item.insertText) &&
        !/\$/.test(item.insertText) &&
        view.state.sliceDoc(head - 2, head) === "()"
      ) {
        view.dispatch({ selection: EditorSelection.cursor(head - 1) });
        bareCall = head - 1;
      }
    }
  } else {
    const parens =
      reference === undefined && editorPrefs().completion.insertParentheses
        ? callParens(item, req.languageId, state.doc.lineAt(start), start, end)
        : null;
    insertedParens = parens;
    let insert = insertText + (parens ? parensSuffix(item.kind, insertText) : "");
    let mergedClose = false;
    const closeChanges = [...fstringChanges];
    if (fstringCloseAt !== null) {
      if (fstringCloseAt <= end) {
        insert += "}";
        mergedClose = true;
      } else closeChanges.push({ from: fstringCloseAt, to: fstringCloseAt, insert: "}" });
    }
    const changes = state.changes([...sortChanges([...extra, ...closeChanges, { from: start, to: end, insert }])]);
    const caret = changes.mapPos(end, 1) - (parens === "inside" ? 1 : 0) - (mergedClose && parens === "inside" ? 1 : 0);
    view.dispatch({
      changes,
      selection: EditorSelection.cursor(caret),
      userEvent: "input.complete",
      annotations: pickedCompletion.of(completion),
      scrollIntoView: true,
    });
  }

  if (item === completion.lsp && !item.additionalEdits.length && item.data != null)
    void applyLateEdits(view, completion, start);
  // Parameter info for a call left open, plain (`()` added here) or a server snippet (`fly(${1})`).
  const callSnippet =
    reference === undefined && item.isSnippet && CALLABLE.has(item.kind ?? "") && /\(\$\{?\d/.test(item.insertText);
  // Unless the item's command asks for it itself (other commands, like jdtls's
  // `java.completion.onDidSelect`, are bookkeeping).
  // A completed control keyword gets `()` too, but has no parameters to show.
  if (((insertedParens === "inside" && item.kind !== "keyword") || callSnippet) && !hintsCommand)
    setTimeout(() => triggerSignatureHelp(view), 0);
  else if (bareCall !== null) void parameterInfoOrLeave(view, bareCall);
  if (reference === undefined || !hintsCommand) runCommand(view, item);
}

/**
 * With several carets, the item goes in at each caret whose text around it matches the main
 * caret's (the typed prefix, and what a replacing edit overwrites), as IDEA completes at all
 * carets. Snippets go in as plain text with the caret at their first stop, since fields cannot
 * be edited at several places at once. False with a single caret, or no other caret matches.
 * For an item its server inserts: the other carets the server's edit is to be repeated at.
 */
function applyAtCarets(
  view: EditorView,
  completion: LspCompletion,
  item: CompletionItem,
  start: number,
  end: number,
  extra: { from: number; to: number; insert: string }[],
): boolean | number[] {
  const state = view.state;
  const { ranges, mainIndex } = state.selection;
  if (ranges.length < 2) return false;
  const head = state.selection.main.head;
  // The server inserts the item at the main caret; `caretAfterServerInsert` repeats it at the
  // others that have the same text before them.
  if (serverInserts(item)) {
    const prefix = state.sliceDoc(start, head);
    return ranges
      .filter((r, i) => i !== mainIndex && r.empty && r.head >= prefix.length)
      .filter((r) => state.sliceDoc(r.head - prefix.length, r.head) === prefix)
      .map((r) => r.head);
  }
  if (head < start || head > end) return false;
  const prefix = state.sliceDoc(start, head);
  const suffix = state.sliceDoc(head, end);
  const sites: { from: number; to: number; main: boolean }[] = [];
  ranges.forEach((r, i) => {
    if (i === mainIndex) return sites.push({ from: start, to: end, main: true });
    if (!r.empty) return;
    const from = r.head - prefix.length;
    const to = r.head + suffix.length;
    if (from < 0 || to > state.doc.length) return;
    if (state.sliceDoc(from, r.head) !== prefix || state.sliceDoc(r.head, to) !== suffix) return;
    sites.push({ from, to, main: false });
  });
  if (sites.length < 2) return false;
  sites.sort((a, b) => a.from - b.from);
  for (let i = 1; i < sites.length; i++) if (sites[i]!.from < sites[i - 1]!.to) return false;
  if (extra.some((c) => sites.some((site) => c.from < site.to && c.to > site.from))) return false;

  // Parentheses depend on what follows each site: `a.cr|` gets them, `b.cr|()` does not.
  const textAt = (site: { from: number; to: number }): { text: string; caret: number } => {
    const { languageId, path } = completion.req;
    const reference = javaReferenceName(item, languageId, state, site.from);
    if (reference !== undefined) return { text: reference, caret: reference.length };
    const insertText = completionInsertText(item, languageId, state.doc, site.from, site.to);
    if (insertsSnippet(item)) return lspSnippetToPlainWithCaret(insertText, snippetVariables(path));
    const parens = editorPrefs().completion.insertParentheses
      ? callParens(item, languageId, state.doc.lineAt(site.from), site.from, site.to)
      : null;
    const text = insertText + (parens ? parensSuffix(item.kind, insertText) : "");
    return { text, caret: text.length - (parens === "inside" ? 1 : 0) };
  };
  const texts = sites.map(textAt);
  const changes = state.changes([
    ...extra,
    ...sites.map((site, i) => ({ from: site.from, to: site.to, insert: texts[i]!.text })),
  ]);
  const cursors = sites.map((site, i) => EditorSelection.cursor(changes.mapPos(site.from, -1) + texts[i]!.caret));
  view.dispatch({
    changes,
    selection: EditorSelection.create(
      cursors,
      sites.findIndex((site) => site.main),
    ),
    userEvent: "input.complete",
    annotations: pickedCompletion.of(completion),
    scrollIntoView: true,
  });
  return true;
}

const CALLABLE = new Set(["function", "method", "constructor"]);
/** Lines where a callable is named, not called (imports, `use` paths). */
const IMPORT_LINE = /^\s*(import|from|use|pub\s+use|export\s+\{|#include|require)\b/;

/** Kinds that name a callable only when their type is a function (`const f = () => …`, an imported function). */
const FUNCTION_TYPED = new Set(["variable", "constant", "field", "property"]);

/** From `(` at `open`, the index of its matching `)`, or -1. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Past a generic parameter list (`<T extends () => void>`) at `at`, if there is one. */
function skipTypeParams(text: string, at: number): number {
  if (text[at] !== "<") return at;
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "<") depth++;
    else if (text[i] === ">" && text[i - 1] !== "=" && --depth === 0) return i + 1;
  }
  return at;
}

/**
 * The parameter list a declaration-style detail shows, or null when it shows none:
 * `(alias) function f(a: T): R` and `(method) K.f(a: T): R` (when `named` callables count),
 * `const f: (a: T) => R` and `(property) f?: () => void` (a function type, as TypeScript
 * describes an imported function or a function-typed binding).
 */
function detailParams(detail: string, named: boolean): string | null {
  const text = detail.replace(/^\s*\([\p{L} ]+\)\s+/u, "");
  const fn = /^(?:declare\s+)?(?:async\s+)?function\*?\s+[\p{L}\p{N}_$]+\s*/u.exec(text);
  const call = named ? /^[\p{L}\p{N}_$.]+\s*(?=[(<])/u.exec(text) : null;
  const head = fn ?? call;
  if (head) {
    const open = skipTypeParams(text, head[0].length);
    const close = text[open] === "(" ? closingParen(text, open) : -1;
    return close < 0 ? null : text.slice(open + 1, close);
  }
  const typed = /^(?:(?:const|let|var|readonly)\s+)*[\p{L}\p{N}_$.]+\??\s*:\s*/u.exec(text);
  if (!typed) return null;
  const open = skipTypeParams(text, typed[0].length);
  if (text[open] !== "(") return null;
  const close = closingParen(text, open);
  return close >= 0 && /^\s*=>/.test(text.slice(close + 1)) ? text.slice(open + 1, close) : null;
}

/** Control-flow keywords whose condition a language writes in parentheses. */
const KEYWORD_PARENS = new Set(["if", "while", "for", "foreach", "switch", "catch"]);

/** Java servers mark every item as a snippet, also one that is only a keyword. */
const insertsSnippet = (item: Pick<CompletionItem, "kind" | "insertText" | "isSnippet">) =>
  item.isSnippet && !(item.kind === "keyword" && KEYWORD_PARENS.has(item.insertText.trim()));

/**
 * Languages whose `if` / `while` / `for` / `switch` / `catch` take their condition in
 * parentheses. Go, Rust, Swift and Python write them without, so a completed keyword gets none.
 */
const KEYWORD_PARENS_LANGUAGES = new Set([
  "c",
  "cpp",
  "csharp",
  "dart",
  "groovy",
  "java",
  "javascript",
  "javascriptreact",
  "kotlin",
  "objective-c",
  "objective-cpp",
  "php",
  "scala",
  "typescript",
  "typescriptreact",
]);

/** What follows a completed keyword or callable: ` ()` for a keyword, `()` for a call. */
function parensSuffix(kind: string | null | undefined, insertText: string): string {
  return kind === "keyword" && !/\s$/.test(insertText) ? " ()" : "()";
}

/** `()` after a completed control-flow keyword where the language writes its condition in parentheses. */
function keywordParens(
  item: Pick<CompletionItem, "insertText">,
  language: string | undefined,
  line: { from: number; text: string },
  end: number,
): "inside" | null {
  if (!language || !KEYWORD_PARENS_LANGUAGES.has(language)) return null;
  if (!KEYWORD_PARENS.has(item.insertText.trim())) return null;
  // `while| (ready)`: the condition is there already.
  return /^(?:\s*\(|[\p{L}\p{N}_$'"`])/u.test(line.text.slice(end - line.from)) ? null : "inside";
}

/** Languages that write a call as `f x`, or `\f{x}` in LaTeX. The .NET methods F# and PowerShell call take parentheses. */
const CALLS_WITHOUT_PARENS = new Set([
  "clojure",
  "fish",
  "fsharp",
  "fsharp.signature",
  "haskell",
  "latex",
  "nix",
  "ocaml",
  "ocaml.interface",
  "powershell",
  "shellscript",
]);

/**
 * Code Completion › Insert parentheses automatically: `()` after a function or
 * method name inserted as plain text (snippets bring their own), with the
 * caret `inside` unless the signature shows no parameters. A variable or
 * property counts when its detail shows a function type: TypeScript lists an
 * imported function as a variable. A control-flow keyword (`if`, `while`, `for`,
 * `foreach`, `switch`, `catch`) gets ` ()` in a language that puts the condition in
 * parentheses. Null when the name is followed by `(` or an identifier, or names an import.
 */
export function callParens(
  item: Pick<CompletionItem, "kind" | "insertText" | "isSnippet" | "labelDetail" | "detail">,
  language: string | undefined,
  line: { from: number; text: string },
  start: number,
  end: number,
): "inside" | "after" | null {
  if (item.kind === "keyword") return keywordParens(item, language, line, end);
  if (item.kind !== "method" && CALLS_WITHOUT_PARENS.has(language ?? "")) return null;
  // An empty text is inserted by the item's server command (kotlin-lsp), parentheses included.
  if (item.isSnippet || !item.kind || !item.insertText || /[(<[{]/.test(item.insertText)) return null;
  const callable = CALLABLE.has(item.kind);
  const params = detailParams(item.detail ?? "", callable);
  if (!callable && (!FUNCTION_TYPED.has(item.kind) || params === null)) return null;
  const next = charAround(line.text, end - line.from);
  if (next && /[(\p{L}\p{N}_$'"`]/u.test(next)) return null;
  if (IMPORT_LINE.test(line.text.slice(0, start - line.from))) return null;
  const sig = item.labelDetail ?? item.detail ?? "";
  if (/^\s*\(\s*\)/.test(sig) || /^\s*fn\s*\(\s*\)|^\s*\(\)\s*(=>|->|:)/.test(sig)) return "after";
  // `function f(): void (+1 overload)`: another overload may take arguments.
  return params?.trim() === "" && !/\(\+\d+ overloads?\)/.test(sig) ? "after" : "inside";
}

/**
 * Some servers (tsserver auto-imports) only compute additional edits on
 * resolve. Apply those that lie before the insertion once they arrive, if the
 * text before it is unchanged.
 */
async function applyLateEdits(view: EditorView, c: LspCompletion, insertedAt: number) {
  const item = await resolveItem(c.req.doc, c.lsp);
  if (!item.additionalEdits.length || !view.dom.isConnected) return;
  const edits = textEditsToChanges(c.req.text, item.additionalEdits).filter(
    (e) => e.to <= Math.min(insertedAt, c.req.pos),
  );
  if (!edits.length) return;
  const limit = Math.max(...edits.map((e) => e.to));
  if (view.state.doc.sliceString(0, limit) !== c.req.text.sliceString(0, limit)) return;
  view.dispatch({ changes: edits, userEvent: "input.complete" });
}

/**
 * Where the caret was when an item its server inserts was picked, and the other carets to
 * repeat the edit at, until that edit lands (`null`: none).
 */
interface ServerInsert {
  at: number;
  others: readonly number[];
  /** The item is a call that takes arguments: the caret goes inside an inserted `()`. */
  inside?: boolean;
}
const awaitServerInsert = StateEffect.define<ServerInsert | null>();
const serverInsertAt = StateField.define<ServerInsert | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(awaitServerInsert)) return e.value;
    // The edit landed, or the caret moved on before it did.
    if (value === null || tr.annotation(remoteChange) || tr.selection) return null;
    return {
      at: tr.changes.mapPos(value.at, -1),
      others: value.others.map((p) => tr.changes.mapPos(p, -1)),
      inside: value.inside,
    };
  },
});

/** The server's edit repeated at other carets: applied as a local edit, so it reaches the document model. */
const mirrorServerInsert = StateEffect.define<{
  changes: { from: number; to: number; insert: string }[];
  main: number;
}>();
const applyServerInsertMirror = EditorView.updateListener.of((u) => {
  for (const tr of u.transactions)
    for (const e of tr.effects) {
      if (!e.is(mirrorServerInsert)) continue;
      const { view } = u;
      const doc = u.state.doc;
      const { changes, main } = e.value;
      queueMicrotask(() => {
        if (!view.dom.isConnected || view.state.doc !== doc) return;
        const mirror = view.state.changes(changes);
        const cursors = [
          { pos: mirror.mapPos(main, 1), main: true },
          ...changes.map((c) => ({ pos: mirror.mapPos(c.from, -1) + c.insert.length, main: false })),
        ].sort((a, b) => a.pos - b.pos);
        view.dispatch({
          changes: mirror,
          selection: EditorSelection.create(
            cursors.map((c) => EditorSelection.cursor(c.pos)),
            cursors.findIndex((c) => c.main),
          ),
          userEvent: "input.complete",
        });
      });
    }
});

/**
 * The server's edit inserts the item at the caret: the caret goes after it, as after any other
 * completion (a remote insertion at the caret would otherwise leave it in front).
 */
const caretAfterServerInsert = EditorState.transactionFilter.of((tr) => {
  const pending = tr.startState.field(serverInsertAt, false);
  const at = pending?.at;
  const caret = tr.startState.selection.main;
  if (
    pending == null ||
    at == null ||
    !tr.docChanged ||
    !tr.annotation(remoteChange) ||
    !caret.empty ||
    caret.head !== at
  )
    return tr;
  let edit: { from: number; to: number; insert: string } | null = null;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (!edit && fromA <= at && toA >= at) edit = { from: fromA, to: toA, insert: inserted.toString() };
  });
  const landed = edit as { from: number; to: number; insert: string } | null;
  if (!landed) return tr;
  const mainAfter = tr.changes.mapPos(at, 1);
  // Further carets (picked with several): the same edit around each, where the text matches.
  const replaced = tr.startState.sliceDoc(landed.from, landed.to);
  const before = at - landed.from;
  const after = landed.to - at;
  const others: { from: number; to: number }[] = [];
  for (const head of pending.others) {
    const from = head - before;
    const to = head + after;
    if (from < 0 || to > tr.startState.doc.length || tr.startState.sliceDoc(from, to) !== replaced) continue;
    if (tr.changes.touchesRange(from, to)) continue;
    others.push({ from: tr.changes.mapPos(from, 1), to: tr.changes.mapPos(to, -1) });
  }
  const inside =
    pending.inside && /\(\)$/.test(landed.insert) && tr.newDoc.sliceString(mainAfter - 2, mainAfter) === "()";
  const selection = EditorSelection.cursor(inside ? mainAfter - 1 : mainAfter);
  if (!others.length) return [tr, { selection, sequential: true }];
  // Not part of this transaction: a remote one is not sent back to the document model.
  const changes = others
    .sort((a, b) => a.from - b.from)
    .map((o) => ({ from: o.from, to: o.to, insert: landed.insert }));
  return [tr, { selection, effects: mirrorServerInsert.of({ changes, main: mainAfter }), sequential: true }];
});

/** Client-side commands handled by the editor itself (VS Code ids servers commonly send). */
const CLIENT_COMMANDS = new Set(["editor.action.triggerParameterHints", "editor.action.triggerSuggest"]);

/** A function or method whose signature lists parameters (`(name: String)`), as far as the item tells. */
function takesArguments(item: Pick<CompletionItem, "kind" | "labelDetail" | "detail">): boolean {
  if (item.kind && !CALLABLE.has(item.kind)) return false;
  return /^\s*\(\s*[^)\s]/.test(item.labelDetail ?? item.detail ?? "");
}

/** kotlin-lsp inserts the item itself (`jetbrains.kotlin.completion.apply`): nothing goes in here. */
function serverInserts(item: CompletionItem): boolean {
  const cmd = item.command?.command;
  return !!cmd && !item.insertText && !CLIENT_COMMANDS.has(cmd) && !cmd.startsWith("editor.");
}

function runCommand(view: EditorView, item: CompletionItem, others: readonly number[] = []) {
  const command = item.command;
  if (!command?.command) return;
  const cmd = command.command;
  const serverInserted = serverInserts(item);
  if (serverInserted)
    view.dispatch({
      effects: awaitServerInsert.of({ at: view.state.selection.main.head, others, inside: takesArguments(item) }),
    });
  if (cmd === "editor.action.triggerParameterHints") setTimeout(() => triggerSignatureHelp(view), 0);
  else if (cmd === "editor.action.triggerSuggest") setTimeout(() => startCompletion(view), 0);
  else if (!CLIENT_COMMANDS.has(cmd) && !cmd.startsWith("editor.")) {
    const doc = docOf(view);
    // Server commands (auto-import, postfix…); resulting edits come back as workspace/applyEdit.
    if (doc)
      void lspRequest(() => commands.lspExecuteCommand(doc.doc, command))
        .catch((e: unknown) => reportLspError(view, e, false))
        .finally(() => {
          // The edit arrives before the command's answer; allow for the document update.
          if (serverInserted)
            setTimeout(() => {
              if (view.dom.isConnected && view.state.field(serverInsertAt, false) != null)
                view.dispatch({ effects: awaitServerInsert.of(null) });
            }, SERVER_INSERT_WAIT_MS);
        });
  }
}

const SERVER_INSERT_WAIT_MS = 1000;

// ---------------------------------------------------------------------------
// Source

const WORD_BEFORE = /[\p{L}\p{N}_$]+$/u;
const VALID_FOR = /^[\p{L}\p{N}_$]*$/u;
/** One token a server may replace whole: a Tailwind class (`items-c`), a CSS value. */
const TOKEN = /^[\p{L}\p{N}_$-]+$/u;

/**
 * Start of the token the server replaces, when it reaches back past our word over
 * hyphens (Tailwind's `items-c`). Items from several servers can be merged, so the
 * most common start among single-token ranges ending at the caret wins.
 */
function serverTokenStart(items: readonly CompletionItem[], doc: Text, pos: number, wordFrom: number): number | null {
  const votes = new Map<number, number>();
  for (const it of items) {
    if (!it.replaceRange) continue;
    const start = posToOffset(doc, it.replaceRange.start);
    const end = posToOffset(doc, it.replaceRange.end);
    if (start >= wordFrom || end < pos) continue;
    if (!TOKEN.test(doc.sliceString(start, pos))) continue;
    votes.set(start, (votes.get(start) ?? 0) + 1);
  }
  let best: number | null = null;
  let most = 0;
  for (const [start, n] of votes) {
    if (n > most) {
      best = start;
      most = n;
    }
  }
  return best;
}

/**
 * `validFor` for a list that may continue across a hyphen. CodeMirror re-queries
 * when this returns false, so only keep the list while an option still starts
 * with the typed text: `items-` continues (Tailwind), `foo-bar` in JS re-queries.
 * A list pruned for a longer token is only valid while the text still starts
 * with that token, so backspacing asks the server again.
 */
export function completionValidFor(items: readonly CompletionItem[], prunedBy: string | null) {
  let labels: string[] | null = null; // built lazily: an explicit list can hold 26k items
  return (text: string): boolean => {
    const typed = text.toLowerCase();
    if (prunedBy && !typed.startsWith(prunedBy)) return false;
    if (VALID_FOR.test(text)) return true;
    if (!text.includes("-") || !TOKEN.test(text)) return false;
    labels ??= items.map((it) => (it.filterText ?? it.label).toLowerCase());
    return labels.some((label) => label.startsWith(typed));
  };
}

// Above this, mapping every item to a CodeMirror option and re-filtering it on each
// keystroke shows up as input lag (Tailwind sends ~26k); below it pruning isn't worth it.
const PRUNE_ABOVE = 2000;

function isSubsequence(needle: string, haystack: string): boolean {
  let at = 0;
  for (const ch of haystack) if (ch === needle[at] && ++at === needle.length) return true;
  return at === needle.length;
}

/**
 * Items that can still match `typed`. Subsequence accepts a superset of what the
 * fuzzy matcher shows for longer text, so typing on loses nothing. `prunedBy` is
 * set only when something was dropped.
 */
export function pruneItems(
  items: readonly CompletionItem[],
  typed: string,
): { items: readonly CompletionItem[]; prunedBy: string | null } {
  if (!typed || items.length <= PRUNE_ABOVE) return { items, prunedBy: null };
  const needle = typed.toLowerCase();
  const kept = items.filter((it) => isSubsequence(needle, (it.filterText ?? it.label).toLowerCase()));
  return kept.length && kept.length < items.length ? { items: kept, prunedBy: needle } : { items, prunedBy: null };
}

let inflight: RequestId | null = null;

function cancelInflight() {
  if (inflight !== null && isTauri()) void commands.cancelRequest(inflight);
  inflight = null;
}

/** Language-data completion sources (keywords etc.), used when no server answers. */
async function fallback(ctx: CompletionContext): Promise<CompletionResult | null> {
  if (cssVariablePrefixAt(ctx) !== null) return null;
  const sources = ctx.state.languageDataAt<CompletionSource | readonly (string | Completion)[]>(
    "autocomplete",
    ctx.pos,
  );
  for (const s of sources) {
    const source = typeof s === "function" ? s : completeFromList(s);
    // oxlint-disable-next-line no-await-in-loop -- next source when this one has no suggestions; first answer wins
    const r = await source(ctx);
    if (r && (r.options.length || r.filter === false)) return r;
  }
  return null;
}

export function makeCompletion(item: CompletionItem, req: RequestContext): LspCompletion {
  if (item.kind === "keyword" && isEmptyMarkup(item.documentation)) {
    const value = languageSemantics(req.language)?.constructDocumentation?.(item.label);
    if (value) item = { ...item, documentation: { kind: "markdown", value } };
  }
  // The lookup handles commit characters itself (focused lookups only, see `lookupKeys`).
  const { commitCharacters: _server, ...cm } = toCmCompletion(item);
  return Object.assign(cm, {
    lsp: item,
    req,
    // CodeMirror merges options with the same label, detail and `apply`: overloads
    // sharing a filterText (`times(other: Int)`, `times(other: Long)`…) and the same
    // name imported from different modules need their own. A Java type's package is
    // shown in the type column (`labelDescription` / `detail`), not CodeMirror's
    // `detail`, and JDT.LS often defers the import edit until resolve — without a
    // distinct apply, only one of those candidates is listed.
    apply:
      cm.displayLabel ||
      (item.filterText && item.filterText !== item.label) ||
      item.additionalEdits.length ||
      item.labelDescription ||
      item.detail ||
      item.labelDetail
        ? (...a: Parameters<typeof applyLsp>) => applyLsp(...a)
        : applyLsp,
    info: (c: Completion) => renderInfo(c as LspCompletion),
  });
}

/**
 * Sources other features contribute via the `openideaCompletion` language-data
 * key (live templates, postfix, SQL). Results matching the longest typed
 * prefix are merged into one list. Options may carry `icon` (an icon name, `null`
 * for none) and `typeText` (the right-aligned type column), like LSP items.
 */
const contributedSource: CompletionSource = async (ctx) => {
  const sources = ctx.state.languageDataAt<CompletionSource>("openideaCompletion", ctx.pos);
  const answers = await Promise.all(sources.map((source) => source(ctx)));
  const results = answers.filter((r): r is CompletionResult => !!r);
  return mergeResults(results);
};

export function mergeResults(results: readonly CompletionResult[]): CompletionResult | null {
  const [first] = results;
  if (!first || results.length === 1) return first ?? null;
  // A contextual prefix such as a template path includes the word a generic source matches.
  const longest = results.reduce((best, r) => (r.from < best.from ? r : best), first);
  const same = results.filter((r) => r.from === longest.from);
  if (same.length === 1) return longest;
  const validFor = same.every(
    (r) => r.validFor instanceof RegExp && r.validFor.source === (longest.validFor as RegExp | undefined)?.source,
  )
    ? longest.validFor
    : undefined;
  return { from: longest.from, to: longest.to, options: same.flatMap((r) => r.options), validFor };
}

/** Optional metadata on contributed (non-LSP) options. */
interface RichCompletion extends Completion {
  icon?: string | null;
  typeText?: string;
  preferExact?: boolean;
}

/** Documents the server could not complete in, so typing doesn't ask again until a server is ready. */
const completionBackoff = featureBackoff();

interface ServerList {
  isIncomplete: boolean;
  items: CompletionItem[];
}

/** An answer still on its way for a caret whose list shows only the plugins' items so far. */
interface Remainder {
  doc: Text;
  pos: number;
  id: number;
  sent: { text: Text; pos: number };
  list: Promise<ServerList>;
}

const remainders = new WeakMap<EditorView, Remainder>();
/** How long an answer nobody took stays available, so a later lookup doesn't reuse an old one. */
const REMAINDER_KEPT_MS = 1000;

/** The answer on its way that also serves `pos`: asked for there, or earlier in the word being typed. */
function remainderAt(view: EditorView | undefined, state: EditorState, pos: number): Remainder | null {
  const pending = view && remainders.get(view);
  if (!pending) return null;
  if (pending.doc === state.doc && pending.pos === pos) return pending;
  const typed = pos - pending.pos;
  if (typed <= 0 || state.doc.length - pending.doc.length !== typed) return null;
  const word = new CompletionContext(state, pos, false).matchBefore(WORD_BEFORE);
  if (!word || word.from > pending.pos) return null;
  const inserted = state.doc.slice(pending.pos, pos);
  return pending.doc.replace(pending.pos, pending.pos, inserted).eq(state.doc) ? pending : null;
}

function dropRemainder(view: EditorView, remainder: Remainder) {
  if (remainders.get(view) === remainder) remainders.delete(view);
}

/** Results made of the plugins' items alone; the language server's follow. */
const earlyResults = new WeakSet<CompletionResult>();
/** Incomplete results the server gave for less of the word than is typed by now. */
const outdatedResults = new WeakSet<CompletionResult>();
/** Trigger characters the document's servers or completion plugins declare, read once per context. */
const triggerCache = new WeakMap<object, Promise<Set<string>>>();

function declaredCompletionTriggers(doc: object & { doc: number }): Promise<Set<string>> {
  let pending = triggerCache.get(doc);
  if (!pending) {
    pending = lspRequest(() => commands.lspCompletionTriggers(doc.doc)).then(
      (items) => new Set(Array.isArray(items) ? items : []),
      () => {
        triggerCache.delete(doc);
        return new Set<string>();
      },
    );
    triggerCache.set(doc, pending);
  }
  return pending;
}

async function lspCompletionSource(ctx: CompletionContext): Promise<CompletionResult | null> {
  const doc = ctx.state.facet(lspDoc);
  if (!doc || doc.readOnly) return null;
  const word = ctx.matchBefore(WORD_BEFORE);
  const beforeText = ctx.state.sliceDoc(Math.max(0, ctx.pos - 128), ctx.pos);
  // Python completes a name typed after `{` in an ordinary string as if the literal were an f-string;
  // accepting converts it. A bare `{` doesn't open the list: most braces in strings are JSON or text.
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  let trigger = triggerCharacter(beforeText, doc.language);
  if (!trigger && !word && !ctx.explicit && /\S$/.test(before) && followsDeclaredTriggers(doc.language))
    trigger = triggerCharacter(beforeText, doc.language, [...(await declaredCompletionTriggers(doc))]);
  const fstringEligible =
    doc.language?.toLowerCase() === "python" &&
    before.includes("{") &&
    (ctx.explicit || (!!word && !/^\d/.test(word.text)) || trigger === ".");
  const occurrence = fstringEligible ? pythonFStringOccurrenceInState(ctx.state, ctx.pos) : null;
  if (!occurrence && !ctx.explicit && !word && !trigger) return null;
  if (!occurrence && !ctx.explicit && word && !trigger && /^\d/.test(word.text)) return null;
  const smart = ctx.state.field(smartLookup, false) ?? false;
  if (!occurrence && !ctx.explicit && completionBackoff.active(doc.doc)) return smart ? null : fallback(ctx);
  const remainder = remainderAt(ctx.view, ctx.state, ctx.pos);
  if (!remainder) {
    if (ctx.view) remainders.delete(ctx.view);
    cancelInflight();
  }
  const id = remainder?.id ?? nextRequestId();
  inflight = id;
  ctx.addEventListener("abort", () => {
    if (inflight === id) cancelInflight();
  });
  // The server answers from the document as synced when the request goes out, which may
  // already hold edits made since this source was asked (an import added above the caret).
  let sent = remainder?.sent ?? { text: ctx.state.doc, pos: ctx.pos };
  let fstringRequest: FStringVirtualRequest | null = null;
  let list: ServerList;
  let superseded = false;
  let early = false;
  try {
    if (occurrence) {
      // The virtual document carries the `f` prefix and closing `}` the real one lacks; the
      // snapshot request sends it to the server without touching the open document.
      fstringRequest = buildFStringVirtualRequestFromDoc(ctx.state.doc, occurrence);
      const request = fstringRequest;
      const items = await lspRequest(
        () => commands.lspSnapshotCompletion(doc.path, request.text, request.pos, id),
        () => inflight === id,
      );
      list = { isIncomplete: false, items };
    } else if (remainder) {
      list = await remainder.list;
      // After a newer keystroke, the lookup for that one takes the answer.
      if (ctx.view?.state.doc === ctx.state.doc) dropRemainder(ctx.view, remainder);
    } else {
      let showEarly: (list: ServerList) => void = () => {};
      const first = new Promise<ServerList>((resolve) => (showEarly = resolve));
      const all = lspRequest(
        () => {
          const now = ctx.view?.state;
          const since = now ? changesSince(now, ctx.state.doc) : null;
          if (now && since) sent = { text: now.doc, pos: since.mapPos(ctx.pos, 1) };
          const onEarly = new Channel<ServerList>();
          // Smart Type picks from the whole list.
          if (ctx.view && !smart) onEarly.onmessage = showEarly;
          return commands.lspCompletion(id, doc.doc, offsetToPos(sent.text, sent.pos), trigger, onEarly);
        },
        () => inflight === id,
      );
      list = await Promise.race([all, first.then((items) => ((early = true), items))]);
      if (early && ctx.view) {
        const { view } = ctx;
        const rest: Remainder = { doc: ctx.state.doc, pos: ctx.pos, id, sent, list: all };
        remainders.set(view, rest);
        all.then(
          () => setTimeout(() => dropRemainder(view, rest), REMAINDER_KEPT_MS),
          () => dropRemainder(view, rest),
        );
        // The only item so far need not be the only one.
        explicitPending.delete(ctx.view);
      }
    }
    completionBackoff.clear(doc.doc);
  } catch (e) {
    if (isUnavailable(e)) {
      completionBackoff.mark(doc.doc);
      return occurrence || smart ? null : fallback(ctx);
    }
    return null;
  } finally {
    superseded = inflight !== id;
    if (inflight === id && !early) inflight = null;
  }
  // Guard against a newer completion request (re-entrancy) superseding this f-string one.
  if (ctx.aborted || (occurrence && superseded)) return occurrence || list.items.length || smart ? null : fallback(ctx);
  const missing =
    occurrence || smart
      ? []
      : (languageSemantics(doc.uiMode)?.missingKeywords?.(ctx.state, word?.from ?? ctx.pos) ?? []);
  if (!list.items.length && !missing.length) return occurrence || smart ? null : fallback(ctx);
  if (fstringRequest) {
    const request = fstringRequest;
    list = { ...list, items: list.items.map((item) => request.mapItem(item)) };
  }
  const wordFrom = word?.from ?? ctx.pos;
  // Tailwind's replace range covers the whole class (`items-c`) while our word is
  // only the `c` after the hyphen; CodeMirror matches a one-character pattern only
  // at the start of a label, so filtering on `c` drops `items-center`.
  const completionFrom =
    (sent.text === (remainder?.doc ?? ctx.state.doc)
      ? serverTokenStart(list.items, sent.text, sent.pos, wordFrom)
      : null) ?? wordFrom;
  const typed = ctx.state.sliceDoc(completionFrom, ctx.pos);
  let lower: ReadonlySet<CompletionItem> = new Set();
  if (smart) {
    const expected = await expectedType(ctx, doc.doc, word?.from ?? ctx.pos);
    if (ctx.aborted) return null;
    if (!expected) {
      smartHint(ctx, tx("No expected type at the caret"));
      return null;
    }
    const from = word?.from ?? ctx.pos;
    const graph = doc.language === "python" ? await pythonInheritanceGraph().catch(() => []) : [];
    const bases = new Map<string, string[]>();
    for (const c of graph) bases.set(c.name, [...(bases.get(c.name) ?? []), ...c.bases]);
    const smartResult = await smartItems(list.items, expected, (item) => resolveItem(doc.doc, item), {
      typed,
      member: ctx.state.sliceDoc(from - 1, from) === ".",
      mentioned: () => mentionedNames(ctx.state.doc.toString()),
      bases: (name) => bases.get(name) ?? [],
      aborted: () => ctx.aborted,
    });
    if (ctx.aborted) return null;
    list = { ...list, items: smartResult.items };
    lower = smartResult.lower;
    if (!list.items.length) {
      smartHint(ctx, tx`No suggestions of type ${expected}`);
      return null;
    }
  }
  const req: RequestContext = {
    doc: doc.doc,
    path: doc.path,
    language: doc.uiMode,
    languageId: doc.language,
    pos: sent.pos,
    text: sent.text,
    ...(fstringRequest ? { fstring: fstringRequest.info } : {}),
  };
  const prefs = editorPrefs().completion;
  let items = withoutDuplicates(
    prefs.matchCase
      ? list.items.filter((it) => matchesCase(it.filterText ?? it.label, typed, prefs.caseSensitivity))
      : list.items,
  );
  if (cssVariablePrefixAt(ctx) !== null) items = items.filter((it) => !it.label.startsWith("--"));
  const pruned = pruneItems(items, typed);
  items = [...pruned.items];
  // A server snippet named like a keyword it also lists (jdtls `interface`, `class`, `enum` declaration
  // skeletons) would replace one word with a whole declaration; IDEA completes the keyword.
  const keywords = new Set(items.filter((it) => it.kind === "keyword").map((it) => it.label));
  const added = missing.filter((label) => !keywords.has(label));
  if (keywords.size) items = items.filter((it) => it.kind !== "snippet" || !keywords.has(it.label));
  // A server snippet named like a live template (jdtls `sout`, `fori`) would be listed twice; the template wins.
  if (items.some((it) => it.kind === "snippet")) {
    const own = await contributedSource(ctx);
    if (ctx.aborted) return null;
    const names = new Set(own?.options.map((o) => o.label));
    if (names.size) items = items.filter((it) => it.kind !== "snippet" || !names.has(it.label));
  }
  const listed = items.map((item): Completion => {
    const option = makeCompletion(item, req);
    // Smart Type: an item that may fit (`Any`) follows the ones that do.
    if (lower.has(item)) option.boost = -10;
    return option;
  });
  const result: CompletionResult = {
    from: completionFrom,
    options: [...listed, ...added.map((label) => ({ label, type: "keyword" }))],
    // "All letters" must re-check case on every keystroke; Smart Type resolved only what matched the typed letters.
    validFor:
      (prefs.matchCase && prefs.caseSensitivity === "all") || (smart && typed)
        ? undefined
        : completionValidFor(items, pruned.prunedBy),
    filter: true,
  };
  if (list.isIncomplete && result.validFor) incompleteResults.add(result);
  if (early) earlyResults.add(result);
  if (list.isIncomplete && remainder && remainder.pos !== ctx.pos) outdatedResults.add(result);
  return result;
}

// ---------------------------------------------------------------------------
// Incomplete lists

/**
 * Lists the server marked incomplete (kotlin-lsp and basedpyright always do, jdtls for a short
 * prefix). Typing on in the word filters the list on screen at once and asks the server again for
 * what is typed by then; its answer replaces the list. Without this, every answer that arrives after
 * the next keystroke is dropped and asked for again, and nothing shows until typing pauses.
 */
const incompleteResults = new WeakSet<CompletionResult>();

/** The server asked again for one document and caret; `fresh` holds its answer until the list takes it. */
interface Refresh {
  doc: Text;
  pos: number;
  fresh?: CompletionResult;
}

const refreshes = new WeakMap<EditorView, Refresh>();

function refreshing(
  result: CompletionResult,
  view: EditorView,
  explicit: boolean,
  source: CompletionSource,
): CompletionResult {
  const { update } = result;
  return {
    ...result,
    update: (current, from, to, ctx) => {
      const refresh = refreshes.get(view);
      if (refresh?.fresh && refresh.doc === ctx.state.doc && refresh.pos === ctx.pos) {
        const { fresh } = refresh;
        refresh.fresh = undefined;
        return fresh;
      }
      const next = update?.(current, from, to, ctx);
      if (!next) return null;
      setTimeout(() => askAgain(view, explicit, source), 0);
      return refreshing(next, view, explicit, source);
    },
  };
}

/**
 * `result` with its option for the same item as `kept` replaced by `kept` itself, since CodeMirror
 * keeps the selection on an identical option only; `null` when it doesn't list that item.
 */
function keepingOption(result: CompletionResult, kept: Completion): CompletionResult | null {
  const { lsp } = kept as Partial<LspCompletion>;
  // A live template belongs to another source, whose list stays.
  if (!lsp) return result;
  const at = result.options.findIndex((option) => {
    const other = (option as Partial<LspCompletion>).lsp;
    return (
      option.label === kept.label &&
      option.displayLabel === kept.displayLabel &&
      other?.kind === lsp.kind &&
      other?.detail === lsp.detail
    );
  });
  return at < 0 ? null : { ...result, options: result.options.map((option, i) => (i === at ? kept : option)) };
}

/**
 * Asks the server again for the editor's current text, unless already asked for it. After an early
 * list, `source` answers with the rest of the same request instead.
 */
function askAgain(view: EditorView, explicit: boolean, source: CompletionSource, afterEarly = false) {
  const { state } = view;
  const pos = state.selection.main.head;
  const asked = refreshes.get(view);
  const rest = remainderAt(view, state, pos);
  if (afterEarly) {
    if (!rest) return;
  } else if (asked && asked.doc === state.doc && asked.pos === pos) return;
  if (!completionStatus(state)) return;
  const refresh: Refresh = { doc: state.doc, pos };
  refreshes.set(view, refresh);
  const current = () =>
    refreshes.get(view) === refresh && view.state.doc === refresh.doc && view.state.selection.main.head === pos;
  void Promise.resolve(source(new CompletionContext(state, pos, explicit, view))).then(
    (result) => {
      // A newer keystroke asks again; a lookup the user moved through keeps its selection; a failed
      // request keeps the list on screen.
      if (!result || !current() || !view.dom.isConnected || view.composing) return;
      if (!completionStatus(view.state)) return;
      // The rest of an early list joins it around the item the user moved to.
      const moved = (selectedCompletionIndex(view.state) ?? 0) > 0 ? selectedCompletion(view.state) : null;
      const fresh = moved && rest ? keepingOption(result, moved) : moved ? null : result;
      if (!fresh) return;
      refresh.fresh = fresh;
      // A typing transaction with no change makes the list consult `update`, which hands it over.
      const swapIn = () =>
        view.dispatch({ annotations: [Transaction.userEvent.of("input.type"), Transaction.addToHistory.of(false)] });
      swapIn();
      if (!afterEarly) return;
      // The early list may not be on screen yet (another source is still pending): offer it again.
      let tries = 20;
      const retry = () => {
        if (!refresh.fresh || !tries-- || !current() || !view.dom.isConnected || !completionStatus(view.state)) return;
        swapIn();
        setTimeout(retry, 50);
      };
      setTimeout(retry, 50);
    },
    () => {},
  );
}

/**
 * The rank a language server gives a candidate: its `sortText` up to the candidate's own name.
 *
 * basedpyright writes `12.9999.print` (keyword arguments in `06.`, declared names in `12.`, excluded
 * library names in `15.`), clangd a score followed by the name (`3f800000print`); both rank equal
 * names alike and leave the rest to the name, so nearest ordering may reorder within that rank. A
 * `sortText` without the name (rust-analyzer's `7ffffff2`, jdtls' `999999179`) is the server's
 * whole ranking, and is kept as it is. Without a `sortText` the server ranks nothing.
 */
function serverRank(c: Completion): string {
  const sortText = (c as NearestCompletion).sortText;
  if (!sortText) return "";
  const names = [c.label, c.displayLabel, c.label.replace(/[=(:]+$/, "")].filter((n): n is string => !!n);
  let at = sortText.length;
  for (const name of names) {
    const i = sortText.indexOf(name);
    if (i > 0 && i < at) at = i;
  }
  return sortText.slice(0, at);
}

/** Values first, then callables, then types: a plain name is what a call is usually written from. */
const KIND_RANK: Record<string, number> = {
  variable: 0,
  field: 0,
  property: 0,
  constant: 0,
  text: 0,
  method: 1,
  function: 1,
  constructor: 1,
  class: 2,
  interface: 2,
  struct: 2,
  type: 2,
  enum: 2,
  keyword: 3,
  snippet: 3,
};

function kindRank(c: Completion): number {
  return c.type ? (KIND_RANK[c.type] ?? 1) : 1;
}

/**
 * Nearest declaration first, then whatever order the language server gave.
 *
 * The server's full `sortText` is the tie-break, not the name: within one bucket it orders a
 * function's keyword arguments as its signature does (`sep`, `end`, `file`, `flush`), and sorting
 * those by name would scramble a list that was already right.
 */
export function compareNearest(a: Completion, b: Completion): number {
  const ra = serverRank(a);
  const rb = serverRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  const distance =
    ((a as NearestCompletion).distance ?? Number.MAX_SAFE_INTEGER) -
    ((b as NearestCompletion).distance ?? Number.MAX_SAFE_INTEGER);
  if (distance !== 0) return distance;
  // Among equally near names, values before callables: a name that holds something is wanted
  // more often than one that has to be called, and a server lists members in one bucket.
  const kind = kindRank(a) - kindRank(b);
  if (kind !== 0) return kind;
  const text = (c: Completion) => (c as NearestCompletion).sortText ?? c.displayLabel ?? c.label;
  return text(a).localeCompare(text(b)) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
}

/**
 * The relevance order (Sort suggestions alphabetically off): nearest declaration first, within the
 * language server's own groups.
 *
 * The backend fills `distance` from the document's scope analysis and the project index; this
 * sorts on it, keeping the source's match filtering so typing narrows the same list. The server's
 * `sortText` ranks a function's keyword arguments and excludes library names to their own buckets,
 * so that rank stays the first key: a name the server pushed back never overtakes a declared one.
 */
/**
 * How closely `label` matches `typed` (lower is better): exact matches and prefixes come before
 * middle-of-identifier fuzzy matches, so typing `if` ranks keyword `if` above `baseUserInfoService`.
 */
function matchTier(label: string, typed: string, ranges: readonly number[]): number {
  if (!typed) return 0;
  if (label === typed) return 0;
  const lowerLabel = label.toLowerCase();
  const lowerTyped = typed.toLowerCase();
  if (lowerLabel === lowerTyped) return 1;
  if (label.startsWith(typed)) return 2;
  if (lowerLabel.startsWith(lowerTyped)) return 3;
  if (ranges[0] === 0) return 4;
  if (ranges.length === 2 && ranges[1]! - ranges[0]! === typed.length) return 5;
  return 6;
}

function validForMatches(
  validFor: NonNullable<CompletionResult["validFor"]>,
  text: string,
  from: number,
  to: number,
  state: EditorState,
): boolean {
  return typeof validFor === "function"
    ? validFor(text, from, to, state)
    : new RegExp(`^(?:${validFor.source})$`, validFor.flags).test(text);
}

/** True when `from` begins a token (the preceding character does not continue it). */
function startsAtBoundary(
  validFor: NonNullable<CompletionResult["validFor"]>,
  text: string,
  from: number,
  to: number,
  state: EditorState,
): boolean {
  if (from <= 0) return true;
  const before = state.sliceDoc(from - 1, from);
  if (before === "\n" || before === "\r") return true;
  return !validForMatches(validFor, before + text, from - 1, to, state);
}

/**
 * Ranges to highlight in the label CodeMirror renders. Filtering still uses the
 * label (the server's `filterText` when it has one); when a different display
 * label is shown, the typed text has to be matched against that text instead,
 * or its offsets would point at the wrong characters. No match leaves it plain.
 */
function displayMatch(completion: Completion, typed: string, labelMatches: readonly number[]): readonly number[] {
  if (!completion.displayLabel) return labelMatches;
  return matchRanges(completion.displayLabel, typed) ?? [];
}

export function sortByNearest(result: CompletionResult, typed: string, state?: EditorState): CompletionResult {
  if (result.filter === false) return result;
  const matched = new Map<Completion, readonly number[]>();
  const tiers = new Map<Completion, number>();
  for (const o of result.options) {
    const m = matchRanges(o.label, typed);
    if (m) {
      matched.set(o, displayMatch(o, typed, m));
      tiers.set(o, matchTier(o.label, typed, m));
    }
  }
  const options = [...matched.keys()].sort((a, b) => tiers.get(a)! - tiers.get(b)! || compareNearest(a, b));
  const { validFor } = result;
  const wasAtBoundary =
    !!validFor &&
    !!state &&
    startsAtBoundary(validFor, typed, result.from, result.to ?? result.from + typed.length, state);
  return {
    from: result.from,
    to: result.to,
    options,
    filter: false,
    getMatch: (c) => matched.get(c) ?? [],
    update: validFor
      ? (_cur, from, to, ctx) => {
          const text = ctx.state.sliceDoc(from, to);
          if (!validForMatches(validFor, text, from, to, ctx.state)) return null;
          if (wasAtBoundary && !startsAtBoundary(validFor, text, from, to, ctx.state)) return null;
          return sortByNearest({ ...result, from }, text, ctx.state);
        }
      : undefined,
  };
}

// Kept between sorts: `localeCompare` with options sets its rules up on every call.
let completionNameOrder: Intl.Collator | undefined;

/** IDEA sorts start matches and other matches separately by their displayed names. */
export function sortAlphabetically(result: CompletionResult, typed: string, state?: EditorState): CompletionResult {
  if (result.filter === false) return result;
  const matched = new Map<Completion, readonly number[]>();
  const starts = new Set<Completion>();
  for (const o of result.options) {
    const m = matchRanges(o.label, typed);
    if (!m) continue;
    matched.set(o, displayMatch(o, typed, m));
    // A CamelHumps start counts (gv → getValue), a loose subsequence doesn't (bu → blockquote).
    const start = m.length > 2 ? wordMatch(o.label, typed)?.[0] : m[0];
    if (start === 0 || (start !== undefined && /^_+$/.test(o.label.slice(0, start)))) starts.add(o);
  }
  const name = (c: Completion) => c.displayLabel ?? c.label;
  const nameOrder = (completionNameOrder ??= new Intl.Collator(undefined, { sensitivity: "base" }));
  const options = [...matched.keys()].sort(
    (a, b) =>
      Number(starts.has(b)) - Number(starts.has(a)) ||
      nameOrder.compare(name(a), name(b)) ||
      name(a).localeCompare(name(b)),
  );
  const { validFor } = result;
  const wasAtBoundary =
    !!validFor &&
    !!state &&
    startsAtBoundary(validFor, typed, result.from, result.to ?? result.from + typed.length, state);
  return {
    from: result.from,
    to: result.to,
    options,
    filter: false,
    getMatch: (c) => matched.get(c) ?? [],
    update: validFor
      ? (_cur, from, to, ctx) => {
          const text = ctx.state.sliceDoc(from, to);
          if (!validForMatches(validFor, text, from, to, ctx.state)) return null;
          if (wasAtBoundary && !startsAtBoundary(validFor, text, from, to, ctx.state)) return null;
          return sortAlphabetically({ ...result, from }, text, ctx.state);
        }
      : undefined,
  };
}

/** Matched ranges of `typed` in `label`, ignoring case: a substring, else a subsequence; null without a match. */
export function matchRanges(label: string, typed: string): number[] | null {
  if (!typed) return [];
  const lower = label.toLowerCase();
  const p = typed.toLowerCase();
  const at = lower.indexOf(p);
  if (at >= 0) return [at, at + p.length];
  const ranges: number[] = [];
  let i = 0;
  for (let j = 0; j < lower.length && i < p.length; j++) {
    if (lower[j] !== p[i]) continue;
    if (ranges.length && ranges[ranges.length - 1] === j) ranges[ranges.length - 1] = j + 1;
    else ranges.push(j, j + 1);
    i++;
  }
  return i === p.length ? ranges : null;
}

/** Code Completion › Match case: first letter only, or every typed letter (as a subsequence). */
export function matchesCase(label: string, typed: string, mode: string): boolean {
  if (!typed) return true;
  if (mode !== "all") {
    const first = typed[0]!;
    const head = label[0] ?? "";
    return head.toLowerCase() !== first.toLowerCase() || head === first;
  }
  let i = 0;
  for (const ch of label) if (ch === typed[i]) i++;
  return i >= typed.length;
}

/**
 * A source another feature restricts the lookup to, via the
 * `openideaExclusiveCompletion` language-data key (`(state) => source | null`;
 * ⌘J's live templates).
 */
function exclusiveSource(ctx: CompletionContext): CompletionSource | null {
  type Provider = (state: CompletionContext["state"]) => CompletionSource | null;
  for (const f of ctx.state.languageDataAt<Provider>("openideaExclusiveCompletion", ctx.pos)) {
    const source = f(ctx.state);
    if (source) return source;
  }
  return null;
}

/**
 * Smart Type completion: while its lookup is open, the language server's items are narrowed to
 * the caret's expected type and the other sources stay out.
 */
const setSmartLookup = StateEffect.define<boolean>();
const smartLookup = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setSmartLookup) ? e.value : v), value),
});

/**
 * Second Basic completion in Python: while its lookup is open, project symbols
 * are added to the server's list.
 */
const setProjectLookup = StateEffect.define<boolean>();
const projectLookup = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setProjectLookup) ? e.value : v), value),
});

/** Ends Smart Type and project-symbol modes when their lookup closes or finds nothing. */
const endLookupModes = EditorView.updateListener.of((u) => {
  const smart = u.state.field(smartLookup);
  const project = u.state.field(projectLookup);
  if ((!smart && !project) || completionStatus(u.startState) === null || completionStatus(u.state) !== null) return;
  queueMicrotask(() => {
    if (completionStatus(u.view.state) !== null) return;
    const effects = [
      ...(u.view.state.field(smartLookup) ? [setSmartLookup.of(false)] : []),
      ...(u.view.state.field(projectLookup) ? [setProjectLookup.of(false)] : []),
    ];
    if (effects.length) u.view.dispatch({ effects });
  });
});

/** The type expected at `from`: an annotated assignment, a `return`, else the active parameter's. */
async function expectedType(ctx: CompletionContext, doc: number, from: number): Promise<string | null> {
  const fromText = expectedFromText(ctx.state, from);
  if (fromText) return fromText;
  const help = await lspRequest(() => commands.lspSignatureHelp(doc, offsetToPos(ctx.state.doc, from))).catch(
    () => null,
  );
  return expectedFromSignature(help);
}

/** Says why the Smart Type lookup is empty, in place of the generic "No suggestions". */
function smartHint(ctx: CompletionContext, text: string) {
  if (!ctx.view) return;
  explicitPending.delete(ctx.view);
  showHint(ctx.view, text, { timeout: 2000 });
}

/** ⌃Space: Basic completion, leaving Smart Type mode as IDEA does. */
export function basicCompletion(view: EditorView): boolean {
  const state = view.state;
  if (state.field(smartLookup, false)) {
    view.dispatch({ effects: [setSmartLookup.of(false), setProjectLookup.of(false)] });
    return explicitCompletion(view);
  }
  const open = completionStatus(state) !== null;
  const project = state.field(projectLookup, false);
  if (project && !open) view.dispatch({ effects: setProjectLookup.of(false) });
  else if (!project && open) view.dispatch({ effects: setProjectLookup.of(true) });
  return explicitCompletion(view);
}

/** ⌃⇧Space: the lookup lists only what fits the expected type at the caret. */
export function smartTypeCompletion(view: EditorView): boolean {
  closeCompletion(view);
  view.dispatch({ effects: [setSmartLookup.of(true), setProjectLookup.of(false)] });
  const started = explicitCompletion(view);
  if (!started) view.dispatch({ effects: setSmartLookup.of(false) });
  return started;
}

// CodeMirror concatenates pre-sorted sources in override order, ignoring boosts.
// Share one query across both sides of the server list, including on prefix updates.
const contributions = new WeakMap<EditorState, ReturnType<CompletionSource>>();

async function contributedItems(ctx: CompletionContext, exact: boolean, sort: typeof sortByNearest) {
  if (!contributions.has(ctx.state)) contributions.set(ctx.state, contributedSource(ctx));
  const result = await contributions.get(ctx.state);
  if (!result) return null;
  if (result.filter === false) return exact ? null : result;
  const options = exact ? result.options.filter((c: RichCompletion) => c.preferExact) : result.options;
  if (!options.length) return { ...result, options };

  function split(sorted: CompletionResult, typed: string): CompletionResult {
    const { update } = sorted;
    return {
      ...sorted,
      options: sorted.options.filter((c: RichCompletion) => (!!c.preferExact && c.label === typed) === exact),
      update: update
        ? (_cur, from, to, next) => {
            const updated = update(sorted, from, to, next);
            return updated && split(updated, next.state.sliceDoc(from, to));
          }
        : undefined,
    };
  }

  const typed = ctx.state.sliceDoc(result.from, result.to ?? ctx.pos);
  return split(sort({ ...result, options }, typed, ctx.state), typed);
}

/**
 * Whether `ctx.pos` is in another language's fragment of the file, by the
 * `openideaEmbeddedAt` language-data key (`(state, pos) => boolean`; SQL in a
 * C# string): only contributed sources answer there, not the file's server or keywords.
 */
function inEmbedded(ctx: CompletionContext): boolean {
  type At = (state: CompletionContext["state"], pos: number) => boolean;
  return ctx.state.languageDataAt<At>("openideaEmbeddedAt", ctx.pos).some((at) => at(ctx.state, ctx.pos));
}

/** Show suggestions as you type: sources only answer explicit requests when it is off. */
function gated(source: CompletionSource, exact = false): CompletionSource {
  const gatedSelf: CompletionSource = (ctx) => {
    if (ctx.explicit && ctx.view) explicitLookups.add(ctx.view);
    if (ctx.state.field(smartLookup, false) && source !== claimingLspSource) return null;
    const only = exclusiveSource(ctx);
    if (only) return source === contributedSource && !exact ? only(ctx) : null;
    if (source !== contributedSource && inEmbedded(ctx)) return null;
    // At a Java declaration's name only names fit: IDEA lists no live templates there, and
    // jdtls' own name proposals repeat the type (`orderBookOrderBook`).
    if (source !== variableNameSource && javaDeclarationAt(ctx)) return null;
    if (
      !ctx.explicit &&
      (ctx.view?.composing ||
        ctx.view?.compositionStarted ||
        !editorPrefs().completion.autoPopup ||
        inplaceRenameActive(ctx.state))
    )
      return null;
    const sort = editorPrefs().completion.sortAlphabetically ? sortAlphabetically : sortByNearest;
    if (source === contributedSource) return contributedItems(ctx, exact, sort);
    return Promise.resolve(source(ctx)).then((r) => {
      if (!r) return r;
      const sorted = sort(r, ctx.state.sliceDoc(r.from, r.to ?? ctx.pos), ctx.state);
      const { view } = ctx;
      if (view && earlyResults.has(r)) {
        // Nothing the plugins sent matches what is typed: there is no list to add to, so wait.
        if (!sorted.options.length) return gatedSelf(ctx);
        setTimeout(() => askAgain(view, ctx.explicit, gatedSelf, true), 0);
        return refreshing(sorted, view, ctx.explicit, gatedSelf);
      }
      if (view && outdatedResults.has(r)) {
        setTimeout(() => {
          if (refreshes.get(view)?.fresh) return;
          refreshes.delete(view);
          askAgain(view, ctx.explicit, gatedSelf);
        }, 0);
      }
      if (!incompleteResults.has(r)) return sorted;
      return ctx.view ? refreshing(sorted, ctx.view, ctx.explicit, gatedSelf) : { ...sorted, update: undefined };
    });
  };
  return gatedSelf;
}

// ---------------------------------------------------------------------------
// Lookup focus, commit characters, explicit invocation

/**
 * As in IDEA, these finish a *focused* lookup with the selected
 * item before being typed; an unfocused auto-popup just
 * closes on them unless Settings › Code Completion › "Insert selected
 * suggestion by pressing space, dot…" is on.
 */
export const COMMIT_CHARS = [".", ",", ";", "=", " ", ":", "("];

/** Lookups the user engaged with: opened explicitly (⌃Space) or navigated with ↑/↓. */
const focusedLookups = new WeakSet<EditorView>();
/** Explicit invocations waiting for their first result (single candidate → insert it). */
const explicitPending = new WeakSet<EditorView>();
/** Lookups requested explicitly by any entry point (⌃Space, ⌘J, a snippet field), not opened by typing. */
const explicitLookups = new WeakSet<EditorView>();

const NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown"]);

/** Whether typing `ch` finishes the open lookup with its selected item. */
export function commitsLookup(
  ch: string,
  focused: boolean,
  insertOnSpecialKeys: boolean,
  itemChars: readonly string[] = [],
): boolean {
  if (!focused && !insertOnSpecialKeys) return false;
  return COMMIT_CHARS.includes(ch) || itemChars.includes(ch);
}

const lookupKeys = Prec.highest(
  EditorView.domEventHandlers({
    keydown(e, view) {
      if (e.isComposing || completionStatus(view.state) !== "active") return false;
      if (NAVIGATION_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        focusedLookups.add(view);
        return false;
      }
      if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) return false;
      const selected = selectedCompletion(view.state);
      if (!selected) return false;
      const itemChars = isLsp(selected) ? selected.lsp.commitCharacters : (selected.commitCharacters ?? []);
      if (!commitsLookup(e.key, focusedLookups.has(view), editorPrefs().completion.insertOnSpecialKeys, itemChars))
        return false;
      if (!acceptCompletion(view)) return false;
      // A call snippet or inserted parentheses already opened the call: the typed one is consumed.
      const head = view.state.selection.main.head;
      if (
        e.key === "(" &&
        (view.state.sliceDoc(head - 1, head) === "(" || view.state.sliceDoc(head - 2, head) === "()")
      ) {
        e.preventDefault();
        return true;
      }
      // `if ()` has the space already.
      if (e.key === " " && view.state.sliceDoc(head - 2, head + 1) === " ()") {
        e.preventDefault();
        return true;
      }
      return false;
    },
  }),
);

/** Moves the open lookup's selection down or up; false when no lookup is open. */
export function moveLookup(view: EditorView, forward: boolean): boolean {
  if (completionStatus(view.state) !== "active") return false;
  focusedLookups.add(view);
  return moveCompletionSelection(forward)(view);
}

/** Inserts the selected item over the rest of the identifier at the caret. */
export function chooseLookupItemReplace(view: EditorView): boolean {
  replaceMode = true;
  try {
    return acceptCompletion(view);
  } finally {
    replaceMode = false;
  }
}

export const REPLACE_ACTION = "editor.chooseLookupItemReplace";
/** Context key: the focused editor shows a completion lookup. */
export const LOOKUP_VISIBLE = "lookupVisible";

/** The dispatcher leaves Tab to the lookup, which may decline it (see the Tab binding below). */
export const lookupTabClaim = (e: KeyboardEvent, stroke: string): boolean =>
  stroke === "Tab" &&
  getContext()[LOOKUP_VISIBLE] === true &&
  e.target instanceof Element &&
  !!e.target.closest(".cm-editor");

/** IDEA inserts a sole candidate right away on explicit invocation (Code Completion › Automatically insert single suggestions). */
const AUTO_INSERT_DELAY = 80; // past CodeMirror's interactionDelay

/** Ends in an ASCII identifier or trigger character that may open auto-popup after IME commit. */
const IME_AUTO_POPUP_TAIL = /[A-Za-z0-9_$!#@.-]$/;

const lookupTracker = ViewPlugin.fromClass(
  class {
    private prev: ReturnType<typeof completionStatus> = null;
    composed = false;
    compositionTimer: ReturnType<typeof setTimeout> | undefined;
    constructor(readonly view: EditorView) {}
    update(u: ViewUpdate) {
      const status = completionStatus(u.state);
      const prev = this.prev;
      this.prev = status;
      if ((status === "active") !== (prev === "active")) setContext(LOOKUP_VISIBLE, status === "active");
      if (status === prev && status !== "active") return;
      const view = this.view;
      if (status === null) {
        focusedLookups.delete(view);
        explicitLookups.delete(view);
        resetLookupDocs();
        if (explicitPending.has(view)) {
          explicitPending.delete(view);
          if (prev === "pending" && !u.docChanged)
            queueMicrotask(() => showHint(view, "No suggestions", { timeout: 2000 }));
        }
      } else if (status === "active" && explicitPending.has(view)) {
        explicitPending.delete(view);
        const options = currentCompletions(u.state);
        if (options.length === 1 && editorPrefs().completion.autoInsertSingle) {
          const doc = u.state.doc;
          setTimeout(() => {
            const state = view.state;
            const now = currentCompletions(state);
            const { head } = state.selection.main;
            const line = state.doc.lineAt(head);
            const column = head - line.from;
            // Keep the lookup open so Tab can replace the remaining identifier.
            if (
              state.doc === doc &&
              completionStatus(state) === "active" &&
              now.length === 1 &&
              now[0] === options[0] &&
              identifierEnd(line.text, column) === column
            )
              acceptCompletion(view);
          }, AUTO_INSERT_DELAY);
        }
      }
    }
    destroy() {
      clearTimeout(this.compositionTimer);
      if (this.prev === "active") setContext(LOOKUP_VISIBLE, false);
    }
  },
  {
    eventHandlers: {
      compositionstart() {
        this.composed = true;
        clearTimeout(this.compositionTimer);
        if (completionStatus(this.view.state) !== null) {
          queueMicrotask(() => {
            if (this.view.dom.isConnected && (this.view.composing || this.view.compositionStarted))
              closeCompletion(this.view);
          });
        }
      },
      compositionend(e) {
        if (!this.composed) return;
        this.composed = false;
        if (typeof e.data !== "string" || !IME_AUTO_POPUP_TAIL.test(e.data)) return;
        clearTimeout(this.compositionTimer);
        // Run after CodeMirror flushes any DOM commit (microtask) and imeCommit cleans separators (0ms).
        this.compositionTimer = setTimeout(() => {
          const { view } = this;
          if (
            !view.dom.isConnected ||
            view.state.readOnly ||
            view.composing ||
            view.compositionStarted ||
            !editorPrefs().completion.autoPopup ||
            inplaceRenameActive(view.state) ||
            completionStatus(view.state) !== null
          )
            return;
          view.dispatch({
            annotations: [Transaction.userEvent.of("input.type"), Transaction.addToHistory.of(false)],
          });
        }, 0);
      },
    },
  },
);

/** ⌃Space: explicit completion with a focused lookup. */
export function explicitCompletion(view: EditorView): boolean {
  explicitPending.add(view);
  const started = startCompletion(view);
  if (!started) explicitPending.delete(view);
  else focusedLookups.add(view);
  return started;
}

// ---------------------------------------------------------------------------
// Rendering

function kindBadge(c: Completion): Node | null {
  const swatch = (c as VariableOption).swatch;
  if (swatch) {
    const span = document.createElement("span");
    span.className = "cm-lsp-kind cm-lsp-swatch";
    span.style.setProperty("--swatch", swatch);
    return span;
  }
  if (!isLsp(c) && "icon" in c) {
    const icon = (c as RichCompletion).icon;
    if (icon) return iconNode(icon, 16, "cm-lsp-kind");
    const blank = document.createElement("span");
    blank.className = "cm-lsp-kind";
    return blank;
  }
  const kind = isLsp(c) ? completionSymbolKind(c.lsp.kind) : (c.type ?? "text");
  const span = iconNode(`symbol-${kind}`, 16, "cm-lsp-kind");
  span.dataset.kind = kind;
  return span;
}

function typeColumn(c: Completion): Node | null {
  const detail = isLsp(c) ? typeColumnText(c.lsp) : (c as RichCompletion).typeText?.replace(/\s+/g, " ");
  if (!detail) return null;
  const span = document.createElement("span");
  span.className = "cm-lsp-type";
  span.textContent = detail;
  return span;
}

/** Toggles Code Completion › Sort suggestions alphabetically (globally) and re-opens the lookup. */
async function toggleSortByName(view: EditorView) {
  const on = !editorPrefs().completion.sortAlphabetically;
  if (isTauri()) {
    const settings = await call(
      commands.settingsSet("global", "editor.completion.sortAlphabetically", JSON.stringify(on)),
    );
    useProject.setState({ settings });
  }
  if (!view.dom.isConnected) return;
  closeCompletion(view);
  startCompletion(view);
}

function sortToggle(view: EditorView): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "cm-lsp-completion-sort";
  button.textContent = tx("Sort by name");
  const on = editorPrefs().completion.sortAlphabetically;
  button.setAttribute("aria-pressed", String(on));
  button.title = tx(on ? "Sort suggestions by relevance" : "Sort suggestions alphabetically");
  // Keep the editor focused so the lookup survives the click.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", () => void toggleSortByName(view).catch(() => {}));
  return button;
}

const completionPopup = ViewPlugin.fromClass(
  class {
    constructor(private view: EditorView) {}
    update(u: ViewUpdate) {
      // The lookup can show partial results while another source is still pending.
      const popup = u.state
        .facet(showTooltip)
        .map((tooltip) => tooltip && getTooltip(this.view, tooltip))
        .find((tooltip) => tooltip?.dom.classList.contains("cm-lsp-completion"));
      if (!popup) return;
      popup.offset ??= { x: -completionLabelOffset, y: 0 };
      const t = popup.dom;
      this.view.requestMeasure({
        key: this,
        read: () => {
          const { left, right } = tooltipBounds(this.view);
          return {
            width: `${Math.max(0, Math.floor(right - left))}px`,
            fontSize: getComputedStyle(this.view.contentDOM).fontSize,
          };
        },
        write: ({ width, fontSize }) => {
          if (!t.isConnected) return;
          const widthChanged = t.style.getPropertyValue("--cm-completion-max-width") !== width;
          if (widthChanged) t.style.setProperty("--cm-completion-max-width", width);
          // The body-level tooltip does not inherit the editor's temporary font zoom.
          const fontChanged = t.style.getPropertyValue("--openidea-editor-font-size") !== fontSize;
          if (fontChanged) t.style.setProperty("--openidea-editor-font-size", fontSize);
          let footer = t.querySelector<HTMLElement>(":scope > .cm-lsp-completion-footer");
          if (!footer) {
            footer = document.createElement("div");
            footer.className = "cm-lsp-completion-footer";
            const tip = document.createElement("span");
            tip.textContent = tx("Press ↵ to insert, ⇥ to replace");
            tip.title = tip.textContent;
            footer.append(tip, sortToggle(this.view));
          }
          // CodeMirror appends a fresh list when the candidates change.
          const list = t.querySelector(":scope > ul");
          const footerMoved = list && list.nextElementSibling !== footer;
          if (footerMoved) list.after(footer);
          // CodeMirror has already measured the lookup. Reposition it before this frame paints.
          if (widthChanged || fontChanged || footerMoved) repositionTooltips(this.view);
        },
      });
    }
  },
);

let pluginClaim: { pos: number; claimed: Promise<boolean> } | null = null;

const claimingLspSource: CompletionSource = (ctx) => {
  const result = Promise.resolve(lspCompletionSource(ctx));
  pluginClaim = {
    pos: ctx.pos,
    claimed: result.then((r) => !!r?.options.some((o) => isLsp(o) && o.lsp.server === 0)).catch(() => false),
  };
  return result;
};

const PATH_ONLY_WHEN_PATH_LIKE = new Set(["php", "blade"]);

export function offersPaths(language: string, before: string): boolean {
  if (!PATH_ONLY_WHEN_PATH_LIKE.has(language)) return true;
  const found = pathContext(before, language);
  return !!found && pathLike(found.prefix);
}

const pathFallbackSource: CompletionSource = async (ctx) => {
  const line = ctx.state.doc.lineAt(ctx.pos);
  if (!offersPaths(ctx.state.facet(lspDoc)?.language ?? "", line.text.slice(0, ctx.pos - line.from))) return null;
  const claim = pluginClaim;
  if (claim && claim.pos === ctx.pos && (await claim.claimed)) return null;
  return pathCompletionSource(ctx);
};

/**
 * Whether Python completion at `from` is in a string, comment, format spec, import
 * statement or attribute name, where project symbols are not offered.
 */
function blockedProjectContext(state: EditorState, from: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1); node; node = node.parent) {
    if (node.name === "FormatSpec") return true;
    if (node.name === "FormatReplacement") return false;
    if (
      node.name === "String" ||
      node.name === "FormatString" ||
      node.name === "Comment" ||
      node.name === "ImportStatement" ||
      node.name === "PropertyName"
    )
      return true;
  }
  return false;
}

/**
 * Second Basic completion in Python: top-level classes, functions and variables from the
 * project index, each with the import its acceptance adds. Only active after Basic was pressed
 * again while the lookup was open.
 */
const projectSymbolSource: CompletionSource = async (ctx) => {
  if (!ctx.state.field(projectLookup, false)) return null;
  const doc = ctx.state.facet(lspDoc);
  if (!doc || doc.readOnly || doc.virtual || doc.language?.toLowerCase() !== "python") return null;
  const word = ctx.matchBefore(WORD_BEFORE);
  if (!word || !word.text) return null;
  if (blockedProjectContext(ctx.state, word.from)) return null;
  let matches: unknown;
  try {
    matches = await call(commands.findSymbols(word.text, "all", 100));
  } catch {
    return null;
  }
  if (!Array.isArray(matches)) return null;
  const root = useProject.getState().project?.root ?? null;
  if (!root) return null;
  const sourceRoots = currentRoots()
    .filter((r) => r.kind === "source" && r.path)
    .map((r) => `${root}/${r.path}`);
  const items = projectSymbolItems(matches as readonly SymbolMatch[], {
    docPath: doc.path,
    docText: ctx.state.doc,
    root,
    sourceRoots,
  });
  if (!items.length) return null;
  const req: RequestContext = {
    doc: doc.doc,
    path: doc.path,
    language: doc.uiMode,
    languageId: doc.language,
    pos: ctx.pos,
    text: ctx.state.doc,
  };
  return { from: word.from, options: items.map((item) => makeCompletion(item, req)), validFor: VALID_FOR };
};

export function completionExtension() {
  return [
    lookupKeys,
    prefetchResolve,
    smartLookup,
    projectLookup,
    endLookupModes,
    autocompletion({
      override: [
        gated(contributedSource, true),
        gated(claimingLspSource),
        gated(contributedSource),
        gated(projectSymbolSource),
        gated(pathFallbackSource),
        gated(cssVariableSource),
        gated(sassMemberSource),
        gated(variableNameSource),
      ],
      icons: false,
      addToOptions: [
        { render: kindBadge, position: 20 },
        { render: typeColumn, position: 90 },
      ],
      optionClass: (c) => {
        // IDEA shows keywords in bold.
        const keyword = (isLsp(c) ? c.lsp.kind : c.type) === "keyword" ? " cm-lsp-keyword-option" : "";
        return (
          (isLsp(c) ? (c.lsp.deprecated ? "cm-lsp-option cm-lsp-deprecated-option" : "cm-lsp-option") : "") + keyword
        );
      },
      tooltipClass: () => "cm-lsp-completion",
      positionInfo: positionCompletionInfo,
    }),
    completionPopup,
    lookupTracker,
    recentChanges,
    serverInsertAt,
    caretAfterServerInsert,
    applyServerInsertMirror,
    Prec.highest(
      keymap.of([
        // macOS: ⌃N / ⌃P are line down / up in text, so they move through the lookup as ↓ / ↑ do.
        { mac: "Ctrl-n", run: (view) => moveLookup(view, true) },
        { mac: "Ctrl-p", run: (view) => moveLookup(view, false) },
        {
          key: "Tab",
          run: (view) => {
            if (completionStatus(view.state) !== "active" || !bindingsFor(REPLACE_ACTION).includes("Tab")) return false;
            if (chooseLookupItemReplace(view)) return true;
            // A lookup that typing opened, refused only by CodeMirror's interactionDelay: close it so Tab
            // does what it does without one (expand a template, move to a field) instead of inserting
            // a tab. A lookup the user requested or navigated keeps Tab.
            if (selectedCompletion(view.state) && !explicitLookups.has(view) && !focusedLookups.has(view))
              closeCompletion(view);
            return false;
          },
        },
      ]),
    ),
  ];
}

export { startCompletion };
