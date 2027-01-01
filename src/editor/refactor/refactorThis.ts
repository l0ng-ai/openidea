/**
 * Refactor This (⌃T) and the Refactor menu actions. One cancellable
 * `refactor*` code-action query per invocation; server actions are mapped to
 * IDEA's refactorings (`catalog.ts`), client-side ones (Rename, Safe Delete,
 * syntax-based Introduce Variable / Constant) are offered when they apply.
 * Menu items always run, and say why with IDEA's "Cannot perform
 * refactoring. <reason>" when nothing applies.
 */
import type { EditorView } from "@codemirror/view";
import { forEachDiagnostic } from "@codemirror/lint";
import type { CodeAction, CodeActionQuery } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { commands, isCancelled } from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { whenSynced } from "@/editor/api";
import { structure } from "@/editor/structure";
import { docOf, isUnavailable, lspRequest } from "@/editor/lsp/lsp";
import { offsetToPos, offsetsToRange, rangeToOffsets } from "@/editor/lsp/positions";
import { showHint, showPendingHint } from "@/editor/lsp/hint";
import { foreground } from "@/editor/lsp/foreground";
import { caretAnchor, openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import { applyCodeAction } from "@/editor/lsp/intentions";
import { planLocalRename } from "@/editor/lsp/syntaxFallback";
import { startPythonMove } from "./pythonMove";
import { startJavaMove } from "./javaMove";
import {
  HIERARCHY_REFACTORINGS,
  REFACTORINGS,
  cannotPerform,
  classifyAction,
  kindAdvertised,
  refactoring,
  type Refactoring,
  type RefactoringId,
} from "./catalog";
import { introduceFallback, type IntroduceKind } from "./introduce";
import { languageName, queryRefactorActions } from "./query";
import {
  EXPRESSION_REFACTORINGS,
  applyIntroduceAction,
  chooseExpressionFirst,
  chooseOccurrences,
  introducesName,
} from "./serverIntroduce";
import { safeDelete } from "./safeDelete";
import { canInvertBoolean, invertBoolean } from "./invertBoolean";
import { canInlinePythonVariable, pythonInlineFallback } from "./pythonInline";
import { consumePostfixIntroduce } from "./postfixIntroduce";
import { canIntroducePythonField } from "./pythonField";
import { startHierarchyRefactoring } from "./hierarchy";
import { SIGNATURE_LANGUAGES, startChangeSignature } from "./signature";
import { EXTRACT_INTERFACE_LANGUAGES, startExtractInterface } from "./extractInterface";

/** Languages with a server that runs the class-hierarchy refactorings (the app-owned JDT extension; Phoxite for PHP). */
const HIERARCHY_LANGUAGES = new Set(["java", "php"]);

/**
 * Companion servers that alone provide these refactorings for a language: when one is
 * missing, invoking a refactoring there offers to install it.
 */
const REFACTORING_SERVERS: Readonly<Record<string, { server: string; ids: ReadonlySet<RefactoringId> }>> = {
  python: {
    server: "pylsp",
    ids: new Set(["extractMethod", "extractVariable", "extractConstant", "extractParameter", "inline"]),
  },
};

/** Languages where tsserver offers "Extract to interface" and "Extract to type alias" (typedef in JavaScript). */
const TYPE_EXTRACT_LANGUAGES = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

/** Outcome of the server query: its answer, or why there is none. */
export type ServerAnswer =
  | { status: "ok"; query: CodeActionQuery }
  | { status: "notReady" }
  | { status: "error"; message: string };

async function askServer(view: EditorView, signal?: AbortSignal, only?: string[]): Promise<ServerAnswer> {
  try {
    // The user waits for this answer: background requests to the same server give way.
    return { status: "ok", query: await foreground(() => queryRefactorActions(view, signal, only)) };
  } catch (e) {
    if (isCancelled(e)) throw e;
    if (isUnavailable(e)) return { status: "notReady" };
    return { status: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Servers that return refactorings only when `only` names `refactor` itself: typescript-language-server,
 * and clangd, whose tweaks are all of kind `refactor`.
 */
const WHOLE_REFACTOR_KIND = new Set([
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "c",
  "cpp",
  "objective-c",
  "objective-cpp",
]);

/** The code action kind to ask `language`'s server for, to get the refactorings of `kind`. */
export function requestKind(kind: string, language: string): string {
  return WHOLE_REFACTOR_KIND.has(language) && kind.startsWith("refactor.") ? "refactor" : kind;
}

/** Server actions per IDEA refactoring, plus the unmapped refactorings (by title). */
export function groupActions(actions: readonly CodeAction[]): {
  mapped: Map<RefactoringId, CodeAction[]>;
  other: CodeAction[];
} {
  const mapped = new Map<RefactoringId, CodeAction[]>();
  const other: CodeAction[] = [];
  for (const a of actions) {
    if (a.disabledReason) continue;
    const id = classifyAction(a);
    if (!id) {
      other.push(a);
      continue;
    }
    let list = mapped.get(id);
    if (!list) mapped.set(id, (list = []));
    list.push(a);
  }
  return { mapped, other };
}

/**
 * Applies the single action, or lets the user pick one. Introduce / Extract
 * actions offer IDEA's occurrences choice and rename the new name in place.
 */
function runActions(
  view: EditorView,
  title: string,
  actions: readonly CodeAction[],
  id: RefactoringId | null = null,
  caretAfterCommit = false,
) {
  if (id && EXPRESSION_REFACTORINGS.has(id) && chooseOccurrences(view, actions, id, caretAfterCommit)) return;
  const apply = (a: CodeAction) =>
    id && introducesName(id) ? applyIntroduceAction(view, a, id, caretAfterCommit) : applyCodeAction(view, a);
  if (actions.length === 1) return apply(actions[0]!);
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, view.state.selection.main.head),
    title,
    items: actions.map((a, i) => ({
      id: `${i}`,
      label: a.title,
      icon: "bulb",
      emphasis: a.isPreferred,
      run: () => apply(a),
    })),
  });
}

const INTRODUCE: Partial<Record<RefactoringId, IntroduceKind>> = {
  extractVariable: "variable",
  extractConstant: "constant",
  extractField: "field",
};

/** First error diagnostic on the selected lines (servers offer nothing over broken code). */
function errorAround(view: EditorView): string | null {
  const sel = view.state.selection.main;
  const from = view.state.doc.lineAt(sel.from).from;
  const to = view.state.doc.lineAt(sel.to).to;
  let error: string | null = null;
  forEachDiagnostic(view.state, (d, a, b) => {
    if (!error && d.severity === "error" && a <= to && b >= from) error = d.message;
  });
  return error;
}

/**
 * IDEA's reason for `r` being unavailable, given the server's answer, in the UI language:
 * [cannotPerform] wraps it in a sentence the hint translates as a whole.
 */
export async function unavailableReason(
  view: EditorView,
  r: Refactoring,
  answer: ServerAnswer,
  actions: readonly CodeAction[],
): Promise<string> {
  const ctx = docOf(view);
  const lang = await languageName(ctx?.language ?? "");
  if (answer.status === "notReady") return tx`No language server for ${lang} is running`;
  if (answer.status === "error") return answer.message;
  const disabled = actions.find((a) => a.disabledReason && classifyAction(a) === r.id)?.disabledReason;
  if (disabled) return disabled;
  if (r.kind && !kindAdvertised(answer.query.advertisedKinds, r.kind)) {
    return tx`The language server for ${lang} doesn't support ${tx(r.label).replace(/…$/, "")}`;
  }
  const error = errorAround(view);
  const reason = tx(r.reason(!view.state.selection.main.empty));
  return error ? tx`${reason} (fix the error first: ${error})` : reason;
}

let menuRun: AbortController | null = null;
/** Hides the waiting hint of the run in `menuRun`. */
let menuHint: (() => void) | null = null;

/** A Refactor menu action (Move…, Inline…, Extract Method…): runs it or says why it can't. */
export async function runRefactoring(view: EditorView, id: RefactoringId): Promise<void> {
  const r = refactoring(id);
  const ctx = docOf(view);
  // Consume the postfix `.var` marker up front, before any await, so it can't leak into a later run.
  const postfixCaret = consumePostfixIntroduce(view);
  if (!ctx) return;
  if (ctx.readOnly || (id === "extractField" && view.state.readOnly)) {
    showHint(view, cannotPerform("The file is read-only"));
    return;
  }
  if (id === "invertBoolean") {
    await invertBoolean(view);
    return;
  }
  if (id === "changeSignature" && SIGNATURE_LANGUAGES.has(ctx.language)) {
    await startChangeSignature(view);
    return;
  }
  if (id === "move" && ctx.language === "http") {
    await executeAction("http.moveRequests");
    return;
  }
  if (id === "move" && ctx.language === "python") {
    await startPythonMove(view);
    return;
  }
  if (id === "move" && ctx.language === "java" && (await startJavaMove(view))) {
    return;
  }
  if (id === "extractInterface" && EXTRACT_INTERFACE_LANGUAGES.has(ctx.language)) {
    await startExtractInterface(view);
    return;
  }
  if ((id === "extractInterface" || id === "extractTypeAlias") && !TYPE_EXTRACT_LANGUAGES.has(ctx.language)) {
    const lang = await languageName(ctx.language);
    showHint(
      view,
      cannotPerform(
        id === "extractInterface"
          ? `Extract Interface is not supported for ${lang}`
          : `Extract Type Alias is not supported for ${lang}`,
      ),
    );
    return;
  }
  if (EXPRESSION_REFACTORINGS.has(id)) await selectStatementExpression(view);
  // IDEA picks the expression first (and the server then extracts exactly that one).
  if (EXPRESSION_REFACTORINGS.has(id) && view.state.selection.main.empty) {
    if (await chooseExpressionFirst(view, () => runRefactoring(view, id))) return;
  }
  menuRun?.abort();
  const run = (menuRun = new AbortController());
  const state = view.state;
  // Nothing else shows until the server answers, which a busy server can take seconds to do.
  // The superseded run's hint goes first: the new one is not shown over another hint.
  menuHint?.();
  const pending = (menuHint = showPendingHint(view, tx("Looking for refactorings…")));
  let answer: ServerAnswer;
  try {
    answer = await askServer(view, run.signal, r.kind ? [requestKind(r.kind, ctx.language)] : undefined);
  } catch (e) {
    if (isCancelled(e)) return;
    throw e;
  } finally {
    pending();
    if (menuHint === pending) menuHint = null;
    if (menuRun === run) menuRun = null;
  }
  if (run.signal.aborted || view.state.doc !== state.doc || !view.state.selection.eq(state.selection)) return;
  const all = answer.status === "ok" ? answer.query.actions : [];
  const actions = groupActions(all).mapped.get(id) ?? [];
  if (actions.length) {
    await runActions(view, r.label.replace(/…$/, ""), actions, id, postfixCaret);
    return;
  }
  const introduce = INTRODUCE[id];
  if (introduce && (introduce !== "field" || ctx.language === "python" || ctx.uiMode === "Python")) {
    // A server offering another extraction there (gopls has only Extract constant for `1 + 2`)
    // takes the selection for an expression: build the variable from the syntax.
    const otherExtraction = [...groupActions(all).mapped.keys()].some((k) => INTRODUCE[k] && k !== id);
    const reason =
      answer.status === "ok"
        ? otherExtraction
          ? "otherKind"
          : "empty"
        : answer.status === "notReady"
          ? "notReady"
          : "error";
    if (await introduceFallback(view, introduce, reason)) return;
  }
  if (id === "inline" && (ctx.language === "python" || ctx.uiMode === "Python")) {
    if (await pythonInlineFallback(view)) return;
  }
  const companion = REFACTORING_SERVERS[ctx.language];
  if (companion?.ids.has(id)) {
    // Only offered when the companion server is not installed (`tools.promptInstall` checks).
    void executeAction("tools.promptInstall", { name: companion.server, refactoring: tx(r.label).replace(/…$/, "") });
  }
  showHint(view, cannotPerform(await unavailableReason(view, r, answer, all)));
}

/** A selected statement `expr;` or `return expr;`, without its keyword and semicolon. */
const STATEMENT = /^(\s*(?:return\s+)?)([\s\S]*?)\s*;\s*$/;

/**
 * IDEA extracts from a selected expression statement or `return` statement the expression in
 * it; a server is only asked about the expression itself.
 */
export async function selectStatementExpression(view: EditorView): Promise<void> {
  const ctx = docOf(view);
  const sel = view.state.selection.main;
  if (!ctx || sel.empty) return;
  const doc = view.state.doc;
  const m = STATEMENT.exec(doc.sliceString(sel.from, sel.to));
  if (!m?.[2]) return;
  const from = sel.from + m[1]!.length;
  const to = from + m[2].length;
  let at;
  try {
    at = await structure.expressionAt(ctx.doc, offsetsToRange(doc, from, to));
  } catch {
    return;
  }
  if (!at.exact || !at.statement || view.state.doc !== doc || !view.state.selection.main.eq(sel)) return;
  const statement = rangeToOffsets(doc, at.statement.range);
  const selected = doc.sliceString(sel.from, sel.to);
  const start = sel.from + (selected.length - selected.trimStart().length);
  const end = sel.to - (selected.length - selected.trimEnd().length);
  if (statement.from !== start || statement.to !== end) return;
  view.dispatch({ selection: { anchor: from, head: to } });
}

/** Whether Rename (and so Safe Delete) has a symbol to act on at the caret. */
async function symbolAtCaret(view: EditorView, serverUp: boolean): Promise<boolean> {
  const ctx = docOf(view)!;
  const pos = offsetToPos(view.state.doc, view.state.selection.main.head);
  if (serverUp) {
    try {
      if (await lspRequest(() => commands.lspPrepareRename(ctx.doc, pos))) return true;
    } catch (e) {
      if (isCancelled(e)) throw e;
    }
  }
  try {
    return (await planLocalRename(ctx, pos)).kind === "plan";
  } catch (e) {
    if (isCancelled(e)) throw e;
    return false;
  }
}

async function expressionAtCaret(view: EditorView, signal: AbortSignal): Promise<boolean> {
  const ctx = docOf(view)!;
  const sel = view.state.selection.main;
  try {
    const at = await structure.expressionAt(ctx.doc, offsetsToRange(view.state.doc, sel.from, sel.to), { signal });
    return !!at.expression;
  } catch (e) {
    if (isCancelled(e)) throw e;
    return false;
  }
}

/** Items of the Refactor This popup, IDEA order: applicable IDEA refactorings, then the server's others. */
export function refactorThisItems(
  view: EditorView,
  answer: ServerAnswer,
  facts: {
    symbol: boolean;
    expression: boolean;
    hierarchy?: boolean;
    signature?: boolean;
    extractInterface?: boolean;
    invertBoolean?: boolean;
    inline?: boolean;
    field?: boolean;
  },
  run: {
    rename: (view: EditorView) => unknown;
    safeDelete: (view: EditorView) => unknown;
    hierarchy?: (view: EditorView, kind: "pullUp" | "pushDown") => unknown;
    signature?: (view: EditorView) => unknown;
    extractInterface?: (view: EditorView) => unknown;
    invertBoolean?: (view: EditorView) => unknown;
    inline?: (view: EditorView) => unknown;
    field?: (view: EditorView) => unknown;
  },
): ListPopupItem[] {
  const { mapped, other } = groupActions(answer.status === "ok" ? answer.query.actions : []);
  const serverUsable = answer.status === "ok";
  const items: ListPopupItem[] = [];
  const caretOnly = view.state.selection.main.empty;
  for (const r of REFACTORINGS) {
    const actions = mapped.get(r.id) ?? [];
    const expression = EXPRESSION_REFACTORINGS.has(r.id);
    let go: (() => unknown) | null = null;
    // With only a caret the expression is chosen first, then the server asked for it.
    if (
      expression &&
      caretOnly &&
      serverUsable &&
      (actions.length || facts.expression) &&
      !(r.id === "extractField" && facts.field)
    )
      go = () => runRefactoring(view, r.id);
    else if (r.id === "changeSignature" && facts.signature && serverUsable && run.signature)
      go = () => run.signature!(view);
    else if (r.id === "extractInterface" && facts.extractInterface && serverUsable && run.extractInterface)
      go = () => run.extractInterface!(view);
    else if (r.id === "invertBoolean" && facts.invertBoolean && !docOf(view)?.readOnly && run.invertBoolean)
      go = () => run.invertBoolean!(view);
    else if (actions.length) go = () => runActions(view, r.label.replace(/…$/, ""), actions, r.id);
    else if (r.id === "inline" && facts.inline && run.inline) go = () => run.inline!(view);
    else if (r.id === "extractField" && facts.field && !view.state.readOnly && !docOf(view)?.readOnly && run.field)
      go = () => run.field!(view);
    else if (r.id === "rename" && facts.symbol) go = () => run.rename(view);
    else if (r.id === "safeDelete" && facts.symbol && !docOf(view)?.readOnly) go = () => run.safeDelete(view);
    else if (HIERARCHY_REFACTORINGS.has(r.id) && facts.hierarchy && serverUsable && run.hierarchy)
      go = () => run.hierarchy!(view, r.id === "pullMembersUp" ? "pullUp" : "pushDown");
    else if (r.id !== "extractField" && INTRODUCE[r.id] && facts.expression && !serverUsable)
      go = () => introduceFallback(view, INTRODUCE[r.id]!, answer.status === "notReady" ? "notReady" : "error");
    if (!go) continue;
    const exec = go;
    items.push({
      id: r.id,
      label: r.label,
      section: r.section,
      shortcut: shortcutLabel(r.action),
      run: () => void exec(),
    });
  }
  other.forEach((a, i) =>
    items.push({
      id: `server${i}`,
      label: a.title,
      icon: "bulb",
      emphasis: a.isPreferred,
      run: () => applyCodeAction(view, a),
    }),
  );
  return items;
}

let thisRun: AbortController | null = null;

/** ⌃T: only the refactorings applicable at the caret. */
export async function refactorThis(view: EditorView, rename: (view: EditorView) => unknown): Promise<void> {
  const ctx = docOf(view);
  if (!ctx) return;
  thisRun?.abort();
  const run = (thisRun = new AbortController());
  await whenSynced(view);
  await selectStatementExpression(view);
  const state = view.state;
  let items: ListPopupItem[];
  try {
    const answer = await askServer(view, run.signal);
    const [symbol, expression] = await Promise.all([
      symbolAtCaret(view, answer.status !== "notReady"),
      expressionAtCaret(view, run.signal),
    ]);
    const hierarchy = HIERARCHY_LANGUAGES.has(ctx.language) && !ctx.readOnly;
    const signature = SIGNATURE_LANGUAGES.has(ctx.language) && !ctx.readOnly && symbol;
    const extractInterface = EXTRACT_INTERFACE_LANGUAGES.has(ctx.language) && !ctx.readOnly;
    const invertible = canInvertBoolean(view);
    const inline = canInlinePythonVariable(view);
    const field = ctx.language === "python" && canIntroducePythonField(view);
    items = refactorThisItems(
      view,
      answer,
      { symbol, expression, hierarchy, signature, extractInterface, invertBoolean: invertible, inline, field },
      {
        rename,
        safeDelete,
        hierarchy: startHierarchyRefactoring,
        signature: startChangeSignature,
        extractInterface: startExtractInterface,
        invertBoolean,
        inline: pythonInlineFallback,
        field: (target) => runRefactoring(target, "extractField"),
      },
    );
  } catch (e) {
    if (isCancelled(e)) return;
    throw e;
  } finally {
    if (thisRun === run) thisRun = null;
  }
  // Superseded, or the caret moved / the text changed meanwhile: the answer is stale.
  if (run.signal.aborted || view.state.doc !== state.doc || !view.state.selection.eq(state.selection)) return;
  if (!items.length) {
    showNothingHere(caretAnchor(view, state.selection.main.head));
    return;
  }
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, state.selection.main.head),
    title: "Refactor This",
    items,
    compact: true,
    numbered: true,
  });
}

/** IDEA's "Nothing here" popup: Refactor This where no refactoring applies (or outside an editor). */
export function showNothingHere(
  anchor: { x: number; y: number } = { x: window.innerWidth / 2, y: window.innerHeight / 3 },
) {
  openPopup({
    kind: "list",
    anchor,
    title: "Refactor This",
    compact: true,
    items: [{ id: "nothing", label: "Nothing here", disabled: "No refactoring applies here", run: () => {} }],
  });
}
