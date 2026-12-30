/**
 * Code actions: the lightbulb on the caret line (debounced lookup), the ⌥↵
 * intentions popup (quick fixes first, preferred in bold), Optimize Imports and
 * Generate. Refactor This and the Refactor menu live in `@/editor/refactor`.
 */
import { beginHistoryGroup, endHistoryGroup } from "./historyGroup";
import { StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { forEachDiagnostic } from "@codemirror/lint";
import { indentUnit } from "@codemirror/language";
import { diff } from "@codemirror/merge";
import {
  commands,
  IpcError,
  isCancelled,
  nextRequestId,
  type CodeAction,
  type Diagnostic,
  type Range,
} from "@/platform/ipc";
import {
  asyncIntentionProviders,
  contributedIntentions,
  contributedIntentionsAsync,
  contributedQuickFixes,
  inspectionControlProviders,
  intentionProviders,
  quickFixProviders,
  intentionsChanged,
  whenSynced,
  type ContributedIntention,
  type DocumentAttachment,
} from "@/editor/api";
import { shortcutLabel } from "@/platform/keymap";
import { debounce, docOf, isUnavailable, lspRequest, reportLspError } from "./lsp";
import { offsetsToRange } from "./positions";
import { showHint } from "./hint";
import { formatLines } from "./format";
import { languageSemantics } from "./semantic";
import type { LanguageSemantics } from "./semantic/languages";
import {
  caretAnchor,
  closePopup,
  openPopup,
  updatePopup,
  useLspPopup,
  type ListPopupItem,
  type ListPreview,
  type PopupPoint,
} from "./popupStore";
import { editPreviewLines } from "./workspaceEdit";
import { featureBackoff } from "./availability";
import { foreground } from "./foreground";
import { iconNode } from "@/ui/iconNode";
import { editorPrefs } from "@/platform/editorSettings";
import { spellingIntentions } from "./spelling";
import { inspectionsAt, type EditorDiagnostic } from "./diagnostics";
import { SPELLING_INSPECTION, inspectionProfile, areReplaced, type InspectionRef } from "@/platform/inspections";
import { editInspectionSettings, intentionControls } from "@/platform/inspectionControls";
import { runInteractiveCodeAction } from "./interactiveCommand";
import { applyCreateTypeQuickFix } from "./javaCreateClass";
import { tx, txPart } from "@/platform/i18n";

const codeActionBackoff = featureBackoff();

const isQuickFix = (a: CodeAction) => !!a.kind && (a.kind === "quickfix" || a.kind.startsWith("quickfix."));

/** The editor's diagnostics with a problem, collected once for judging several actions. */
function shownProblems(view: EditorView): EditorDiagnostic[] {
  const problems: EditorDiagnostic[] = [];
  forEachDiagnostic(view.state, (d: EditorDiagnostic) => {
    if (d.problem) problems.push(d);
  });
  return problems;
}

/**
 * Whether any quick-fix action fixes an error: a declared problem matching an error-severity
 * diagnostic, or — for an action that declares none or matches none — an error on the caret line.
 * `problems` holds the shown diagnostics, scanned once for all actions.
 */
function fixesAnyError(
  actions: readonly CodeAction[],
  problems: readonly EditorDiagnostic[],
  onErrorLine: () => boolean,
): boolean {
  const fixes = actions.filter(isQuickFix);
  if (!fixes.length) return false;
  const declared = fixes.filter((a) => a.diagnostics?.length);
  if (!declared.length) return onErrorLine();
  const unmatched = new Set(declared);
  for (const d of problems) {
    const problem = d.problem;
    if (!problem) continue;
    const matching = actionsForDiagnostic(declared, problem);
    if (!matching.length) continue;
    if (d.severity === "error") return true;
    for (const a of matching) unmatched.delete(a);
  }
  return (unmatched.size > 0 || fixes.length > declared.length) && onErrorLine();
}

/**
 * The red bulb is reserved for fixes of errors. An action is judged by the problems it says it
 * fixes, at the severity the editor shows them with; when there are none, by the caret line.
 */
function fixesError(view: EditorView, a: CodeAction): boolean {
  if (!isQuickFix(a)) return false;
  if (!a.diagnostics?.length) return quickFixIcon(view) === "bulb-fix";
  return fixesAnyError([a], shownProblems(view), () => quickFixIcon(view) === "bulb-fix");
}

/** The red bulb when the caret line has an error, else the ordinary one. */
export function quickFixIcon(view: EditorView): "bulb" | "bulb-fix" {
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head);
  let error = false;
  forEachDiagnostic(view.state, (d, from, to) => {
    if (d.severity === "error" && from <= line.to && to >= line.from) error = true;
  });
  return error ? "bulb-fix" : "bulb";
}

const isFixItem = (item: ListPopupItem) => item.quickFix ?? item.icon === "bulb-fix";

/** Local and language-server fixes share icons and are grouped separately from other actions. */
export function listedIntentions(view: EditorView, items: ListPopupItem[]): ListPopupItem[] {
  const rank = (item: ListPopupItem) =>
    (item.disabled ? 8 : 0) + (item.gutter ? 4 : 0) + (isFixItem(item) ? 0 : 2) + (item.emphasis ? 0 : 1);
  const lineIcon = quickFixIcon(view);
  const icon = (item: ListPopupItem) => (item.errorFix === undefined ? lineIcon : item.errorFix ? "bulb-fix" : "bulb");
  return items
    .map((item) => {
      const fix = isFixItem(item);
      return {
        ...item,
        ...(fix && { quickFix: true, icon: icon(item) }),
        section: item.section ?? {
          id: item.disabled ? "unavailable" : item.gutter ? "gutter" : fix ? "quick-fixes" : "intentions",
        },
      };
    })
    .sort((a, b) => rank(a) - rank(b));
}

/** IDEA ordering: quick fixes first, preferred before others, disabled last; stable otherwise. */
export function sortCodeActions(actions: readonly CodeAction[]): CodeAction[] {
  const rank = (a: CodeAction) => (a.disabledReason ? 4 : 0) + (isQuickFix(a) ? 0 : 2) + (a.isPreferred ? 0 : 1);
  return actions
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .map((x) => x.a);
}

/** Servers that omit diagnostic tags retain range-based actions. Tagged actions must match the problem. */
export function actionsForDiagnostic(actions: readonly CodeAction[], problem: Diagnostic): CodeAction[] {
  if (!actions.some((a) => a.diagnostics?.length)) return [...actions];
  return actions.filter((a) =>
    a.diagnostics?.some(
      (d) =>
        d.message === problem.message &&
        d.range.start.line === problem.range.start.line &&
        d.range.start.col === problem.range.start.col &&
        d.range.end.line === problem.range.end.line &&
        d.range.end.col === problem.range.end.col &&
        (d.code == null || problem.code == null || d.code === problem.code) &&
        (d.source == null || problem.source == null || d.source === problem.source),
    ),
  );
}

function cancelled(): IpcError {
  return new IpcError({ kind: "cancelled", message: "cancelled" });
}

/** Code actions through the cancellable host command; `signal` cancels the request there. */
async function queryCodeActions(
  doc: number,
  range: Range,
  only: string[],
  signal?: AbortSignal,
): Promise<CodeAction[]> {
  if (signal?.aborted) throw cancelled();
  const request = nextRequestId();
  const cancel = () => void commands.cancelRequest(request).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = await lspRequest(
      () => commands.lspCodeActionQuery(request, doc, range, only),
      () => !signal?.aborted,
    );
    if (signal?.aborted) throw cancelled();
    const profile = inspectionProfile();
    // The built-in inspection offers its own fix.
    return result.actions.filter((a) => !areReplaced(profile, a.diagnostics ?? []));
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

async function fetchActions(
  view: EditorView,
  only: string[],
  whole = false,
  rangeOf?: LanguageSemantics["generateRange"],
  signal?: AbortSignal,
): Promise<CodeAction[]> {
  const doc = docOf(view);
  if (!doc) return [];
  await whenSynced(view);
  const target = rangeOf?.(view.state);
  const sel = target ?? view.state.selection.main;
  const range = whole
    ? offsetsToRange(view.state.doc, 0, view.state.doc.length)
    : offsetsToRange(view.state.doc, sel.from, sel.to);
  const actions = await queryCodeActions(doc.doc, range, only, signal);
  if (signal?.aborted) throw cancelled();
  return target?.prepare ? target.prepare(view, actions) : actions;
}

interface PlacedProblem {
  from: number;
  to: number;
  severity: string;
}

/**
 * As in IDEA, when no error touches the caret, the fixes of an
 * error elsewhere on the caret line are offered too. The errors to ask about,
 * in line order; none when an error is at the caret.
 */
export function lineErrorsAwayFromCaret(
  problems: readonly PlacedProblem[],
  lineFrom: number,
  lineTo: number,
  caret: number,
): PlacedProblem[] {
  const errors = problems.filter((p) => p.severity === "error");
  if (errors.some((p) => p.from <= caret && caret <= p.to)) return [];
  return errors.filter((p) => p.from >= lineFrom && p.from <= lineTo).sort((a, b) => a.from - b.from);
}

/**
 * ⌥↵ / lightbulb actions: those at the caret plus, as in IDEA, quick fixes of
 * another error on the line. Both are asked at once: the line's errors are a
 * separate query the server answers independently, so waiting for the caret's
 * answer first would double the latency of every ⌥↵ on a broken line.
 */
async function fetchIntentions(view: EditorView, signal?: AbortSignal): Promise<CodeAction[]> {
  const state = view.state;
  const doc = docOf(view);
  const sel = state.selection.main;
  const problems: PlacedProblem[] = [];
  const line = doc && sel.empty ? state.doc.lineAt(sel.head) : null;
  if (line) forEachDiagnostic(state, (d, from, to) => problems.push({ from, to, severity: d.severity }));
  const errors = line ? lineErrorsAwayFromCaret(problems, line.from, line.to, sel.head) : [];

  const lineFixes = async (): Promise<CodeAction[]> => {
    for (const p of errors) {
      if (signal?.aborted) return [];
      // oxlint-disable-next-line no-await-in-loop -- returns the first line's fixes; a stale document stops the search entirely
      const more = await queryCodeActions(
        doc!.doc,
        offsetsToRange(state.doc, p.from, p.to),
        ["quickfix"],
        signal,
      ).catch(() => null);
      if (more === null || signal?.aborted || view.state.doc !== state.doc) return [];
      // Disabled ones and duplicates of the caret's actions are dropped below.
      if (more.some((a) => isQuickFix(a) && !a.disabledReason)) return more;
    }
    return [];
  };

  const [main, more] = await Promise.all([
    fetchActions(view, [], false, undefined, signal),
    errors.length ? lineFixes() : Promise.resolve([]),
  ]);
  const actions = main.filter((a) => !a.disabledReason);
  if (view.state.doc !== state.doc) return actions;
  const titles = new Set(actions.map((a) => a.title));
  const extra = more.filter((a) => isQuickFix(a) && !a.disabledReason && !titles.has(a.title));
  return extra.length ? [...actions, ...extra] : actions;
}

export type EditorQuickFix = CodeAction | { title: string; run: () => void | Promise<void> };

/** Enabled quick fixes of the problem at `from..to`, including local inspections. */
export async function quickFixesAt(
  view: EditorView,
  from: number,
  to: number,
  problem?: Diagnostic,
): Promise<EditorQuickFix[]> {
  const local = contributedQuickFixes(view, from, to, problem).map((fix) => ({ title: fix.label, run: fix.run }));
  const doc = docOf(view);
  if (!doc) return local;
  try {
    await whenSynced(view);
    const actions = await lspRequest(() =>
      commands.lspCodeActions(doc.doc, offsetsToRange(view.state.doc, from, to), ["quickfix"]),
    );
    const matching = problem ? actionsForDiagnostic(actions, problem) : actions;
    return [...local, ...sortCodeActions(matching.filter((a) => isQuickFix(a) && !a.disabledReason))];
  } catch (e) {
    if (local.length) return local;
    throw e;
  }
}

/**
 * ⌥⇧↵: applies the preferred (else first) quick fix of the most severe problem
 * at the caret, or of one elsewhere on the caret line.
 */
export async function applyQuickFix(view: EditorView) {
  const state = view.state;
  const caret = state.selection.main.head;
  const line = state.doc.lineAt(caret);
  const problems: Array<PlacedProblem & { rank: number; problem?: Diagnostic }> = [];
  forEachDiagnostic(state, (d, from, to) => {
    if (d.severity === "hint" || to < line.from || from > line.to) return;
    const rank =
      (d.severity === "error" ? 0 : d.severity === "warning" ? 1 : 2) + (from <= caret && caret <= to ? 0 : 3);
    problems.push({ from, to, severity: d.severity, rank, problem: (d as EditorDiagnostic).problem });
  });
  problems.sort((a, b) => a.rank - b.rank);
  try {
    for (const p of problems) {
      // oxlint-disable-next-line no-await-in-loop -- applies the first available fix, then stops; later fixes are not requested
      const fix = (await foreground(() => quickFixesAt(view, p.from, p.to, p.problem)))[0];
      if (view.state.doc !== state.doc) return;
      if (fix) return applyCodeAction(view, fix);
    }
  } catch (e) {
    reportLspError(view, e, true);
    return;
  }
  showHint(view, "No quick fixes available");
}

/**
 * Commands a server leaves to the client (jdtls' `java.action.applyRefactoringCommand`, which
 * opens a dialog or asks for a destination). A handler returns false for arguments it doesn't take.
 */
type ClientCommand = (view: EditorView, args: readonly unknown[], action: CodeAction) => Promise<boolean>;
const clientCommands = new Map<string, ClientCommand>();

export function registerClientCommand(name: string, run: ClientCommand): () => void {
  clientCommands.set(name, run);
  return () => {
    if (clientCommands.get(name) === run) clientCommands.delete(name);
  };
}

function parseArgument(arg: string): unknown {
  try {
    return JSON.parse(arg);
  } catch {
    return arg;
  }
}

export async function applyCodeAction(view: EditorView, action: EditorQuickFix) {
  if ("run" in action) return action.run();
  const doc = docOf(view);
  if (!doc) return;
  if (action.disabledReason) {
    showHint(view, action.disabledReason);
    return;
  }
  if (await applyCreateTypeQuickFix(view, doc, action)) return;
  const client = !action.edit && action.command ? clientCommands.get(action.command.command) : undefined;
  if (client && (await client(view, action.command!.arguments.map(parseArgument), action))) return;
  const before = view.state.doc;
  // The server's edit and its reformatting undo as one step (with the refactoring's own Undo).
  const grouped = beginHistoryGroup(view);
  try {
    try {
      if (!(await runInteractiveCodeAction(doc.doc, action))) return;
    } catch (e) {
      reportLspError(view, e, true);
      return;
    }
    if (!action.kind?.startsWith("source.organizeImports") && !action.kind?.startsWith("source.fixAll"))
      await reformatGenerated(view, before);
  } finally {
    if (grouped) endHistoryGroup(view, "quickfix");
  }
}

/**
 * Code the server generated follows its own indentation (jdtls tabs,
 * tsserver 4 spaces); like IDEA, the lines an action inserted are reformatted
 * to the file's style.
 */
async function reformatGenerated(view: EditorView, before: Text) {
  for (let i = 0; i < 100 && view.state.doc === before; i++) {
    // oxlint-disable-next-line no-await-in-loop -- polls for the generated edit to land before formatting it
    await new Promise((r) => setTimeout(r, 20));
  }
  // Bottom up, so the line numbers of the hunks above stay valid.
  for (const lines of changedLines(before, view.state.doc).reverse()) {
    if (lines.to - lines.from < 1) continue;
    const doc = view.state.doc;
    const shift = indentUnderBrace(doc, lines.from, lines.to, view.state.facet(indentUnit));
    // A server that generated code without its context formats ranges the same
    // way (back to column 0): its range formatting is skipped then.
    if (shift.length) view.dispatch({ changes: shift, userEvent: "format", scrollIntoView: false });
    else {
      // oxlint-disable-next-line no-await-in-loop -- hunks are formatted bottom up so earlier line numbers stay valid
      const formatted = await formatLines(view, doc.line(lines.from).from, doc.line(lines.to).to);
      if (!formatted && view.state.doc !== doc) return;
    }
  }
}

/**
 * Generated lines right under a `{` line but not indented past it (servers
 * that format the snippet on its own, kotlin-language-server): the block moves
 * one level in, keeping its own nesting. Never applies to indentation-based
 * languages, whose blocks don't open with `{`.
 */
export function indentUnderBrace(
  doc: Text,
  fromLine: number,
  toLine: number,
  unit: string,
): Array<{ from: number; insert: string }> {
  if (fromLine < 2) return [];
  const prev = doc.line(fromLine - 1).text;
  if (!prev.trimEnd().endsWith("{")) return [];
  const lead = (t: string) => t.slice(0, t.length - t.trimStart().length);
  const target = lead(prev) + unit;
  let first: string | null = null;
  for (let n = fromLine; n <= toLine && first === null; n++)
    if (doc.line(n).text.trim()) first = lead(doc.line(n).text);
  if (first === null || first.length > lead(prev).length || !target.startsWith(first)) return [];
  const extra = target.slice(first.length);
  const out: Array<{ from: number; insert: string }> = [];
  for (let n = fromLine; n <= toLine; n++) {
    const line = doc.line(n);
    if (line.text.trim()) out.push({ from: line.from, insert: extra });
  }
  return out;
}

/**
 * 1-based line spans of `after` that an edit changed, top to bottom: an added
 * import and the code using it are separate spans, so the user's code between
 * them is left alone.
 */
export function changedLines(before: Text, after: Text): Array<{ from: number; to: number }> {
  if (before.eq(after)) return [];
  const spans: Array<{ from: number; to: number }> = [];
  const a = before.toString();
  const b = after.toString();
  for (const c of diff(a, b)) {
    // Text inserted at a line's end or start (`{⏎ added`, `added⏎`) leaves that line as it was.
    const lead = b[c.fromB] === "\n" && (c.toA === c.fromA || a[c.fromA] === "\n");
    const trail = c.toB > c.fromB && b[c.toB - 1] === "\n" && (c.toA === c.fromA || a[c.toA - 1] === "\n");
    const from = after.lineAt(lead ? c.fromB + 1 : c.fromB).number;
    const end = trail ? c.toB - 1 : c.toB;
    const to = Math.max(from, after.lineAt(end).number);
    const last = spans[spans.length - 1];
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
    else spans.push({ from, to });
  }
  return spans;
}

/**
 * Applies the server's `kind` action to the whole document without UI (Actions on Save,
 * Code Cleanup). Fix-all runs once per server that offers it, one after another, each
 * asked again for the document as the previous one left it (VS Code's codeActionsOnSave):
 * vtsls and ESLint both answer `source.fixAll` for a TypeScript file.
 */
export async function applyKindSilently(
  target: EditorView | DocumentAttachment,
  kind: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const doc = "context" in target ? target.context() : docOf(target);
  if (!doc || doc.readOnly) return false;
  const text = () => ("context" in target ? target.contents() : target.state.doc);
  const fetch = async () => {
    if (signal?.aborted) return [];
    if (!("context" in target)) return fetchActions(target, [kind], true);
    if (target.readOnly) return [];
    await target.synced();
    if (signal?.aborted) return [];
    const content = target.contents();
    const range = offsetsToRange(content, 0, content.length);
    return lspRequest(() => commands.lspCodeActions(doc.doc, range, [kind]));
  };
  const matching = (actions: CodeAction[], server?: CodeAction["server"]) =>
    actions.filter(
      (a) =>
        a.kind?.startsWith(kind) &&
        !a.disabledReason &&
        !isLazyPluginAction(a) &&
        (server === undefined || a.server === server),
    );
  const pick = (actions: CodeAction[]) => actions.find((a) => a.isPreferred) ?? actions[0];
  let actions: CodeAction[];
  try {
    actions = matching(await fetch());
  } catch (e) {
    console.warn(`[lsp] ${kind} on ${doc.path} failed`, e);
    return false;
  }
  if (signal?.aborted) return false;
  const first = pick(actions);
  if (!first) return false;
  const servers = kind.startsWith("source.fixAll")
    ? [first.server, ...new Set(actions.map((a) => a.server).filter((s) => s !== first.server))]
    : [first.server];
  let applied = false;
  for (const [i, server] of servers.entries()) {
    if (signal?.aborted) break;
    let action: CodeAction | undefined = first;
    if (i > 0) {
      // The previous server's edit changed the document: this one's answer must be fresh.
      try {
        // oxlint-disable-next-line no-await-in-loop -- the previous server's edit changed the document; this answer must be fresh
        action = pick(matching(await fetch(), server));
      } catch (e) {
        console.warn(`[lsp] ${kind} on ${doc.path} failed`, e);
        continue;
      }
      if (signal?.aborted) break;
      if (!action) continue;
    }
    if (signal?.aborted) break;
    const before = text();
    // A resolved plugin action (server 0) can carry a file to show in its data.
    // Apply its edit in the background while leaving navigation where it is.
    const chosen =
      "context" in target && action.server === 0 && action.edit && !action.command ? { ...action, data: null } : action;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each server's edit is applied before the next server is queried
      await lspRequest(() => commands.lspApplyCodeAction(doc.doc, chosen));
    } catch (e) {
      console.warn(`[lsp] applying ${chosen.kind} on ${doc.path} failed`, e);
      continue;
    }
    applied = true;
    for (let j = 0; j < 25 && text() === before && !signal?.aborted; j++) {
      // oxlint-disable-next-line no-await-in-loop -- polls for this server's edit before moving to the next server
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return applied;
}

/**
 * Sorted, one action per title: servers can report the same action under two
 * kinds (jdtls: "Generate toString()" as quickassist and source.generate).
 */
export function listedCodeActions(actions: readonly CodeAction[]): CodeAction[] {
  const seen = new Set<string>();
  return sortCodeActions(actions).filter((a) => !seen.has(a.title) && !!seen.add(a.title));
}

function actionItems(
  view: EditorView,
  actions: CodeAction[],
  resolved?: Map<CodeAction, Promise<CodeAction>>,
  actionIcon?: (action: CodeAction) => string,
): ListPopupItem[] {
  return listedCodeActions(actions).map((a, i) => ({
    id: `lsp:${i}`,
    label: a.title,
    icon: actionIcon?.(a) ?? (fixesError(view, a) ? "bulb-fix" : "bulb"),
    quickFix: isQuickFix(a),
    errorFix: fixesError(view, a),
    emphasis: a.isPreferred,
    disabled: a.disabledReason,
    // The edit the preview already resolved is applied as is.
    run: async () => applyCodeAction(view, (await resolved?.get(a)?.catch(() => a)) ?? a),
  }));
}

function isLazyPluginAction(action: CodeAction): boolean {
  return action.server === 0 && !action.edit && !action.command;
}

/** The action with its edit (resolved once per popup; servers may compute edits lazily). */
function resolveOnce(
  doc: number,
  action: CodeAction,
  cache: Map<CodeAction, Promise<CodeAction>>,
): Promise<CodeAction> {
  let p = cache.get(action);
  if (!p) {
    p =
      action.edit || action.command
        ? Promise.resolve(action)
        : lspRequest(() => commands.lspResolveCodeAction(doc, action));
    cache.set(action, p);
    p.catch(() => cache.delete(action));
  }
  return p;
}

/** Intention preview (IDEA's side panel): the diff the action would make to this file. */
export async function intentionPreview(
  view: EditorView,
  action: CodeAction,
  cache: Map<CodeAction, Promise<CodeAction>>,
  signal: AbortSignal,
): Promise<ListPreview | null> {
  const ctx = docOf(view);
  if (!ctx) return null;
  // Lazy plugin actions can ask the user; resolve only after invocation.
  if (isLazyPluginAction(action)) {
    return { kind: "text", text: "Preview isn't available for this action" };
  }
  const doc = view.state.doc;
  const full = await resolveOnce(ctx.doc, action, cache);
  if (signal.aborted || view.state.doc !== doc) return null;
  const files = full.edit?.files ?? [];
  const here = files.find((f) => f.kind === "edit" && f.path === ctx.path);
  const others = new Set(files.map((f) => (f.kind === "rename" ? f.from : f.path)).filter((p) => p !== ctx.path)).size;
  const note =
    others === 1 ? tx("Also changes 1 other file") : others ? tx`Also changes ${others} other files` : undefined;
  if (here?.kind === "edit") {
    const lines = editPreviewLines(doc, here.edits);
    if (lines.length) return { kind: "diff", lines, note };
  }
  if (note) return { kind: "text", text: note };
  return {
    kind: "text",
    text: full.command && !full.edit ? "Preview isn't available for this action" : "No changes in this file",
  };
}

/**
 * IDEA's → menu on inspection-derived intentions: with one inspection reporting
 * at the caret its quick fixes get its controls (Edit inspection profile
 * setting, Disable inspection); otherwise each inspection there gets a row of
 * its own. Typo fixes carry theirs already.
 */
export function withInspectionControls(view: EditorView, items: ListPopupItem[]): ListPopupItem[] {
  const doc = docOf(view);
  if (!doc) return items;
  const inspections = inspectionsAt(doc.path, view.state.doc, view.state.selection.main.head).filter(
    (i) => i.id !== SPELLING_INSPECTION,
  );
  if (!inspections.length) return items;
  const fixes = items.filter((i) => isFixItem(i) && !i.submenu);
  const controls = (inspection: InspectionRef) => [
    ...intentionControls(inspection),
    ...view.state.facet(inspectionControlProviders).flatMap((provide) => provide(view, inspection.id)),
  ];
  if (inspections.length === 1 && fixes.length) {
    const submenu = controls(inspections[0]!);
    return items.map((i) => (fixes.includes(i) ? { ...i, submenu } : i));
  }
  const others = items.filter((i) => !i.gutter);
  return [
    ...others,
    ...inspections.map((inspection) => ({
      id: `inspection:${inspection.id}`,
      label: tx`Inspection '${txPart(inspection.name)}' options`,
      section: { id: "inspection-options" },
      icon: "settings",
      run: () => editInspectionSettings(inspection.id),
      submenu: controls(inspection),
    })),
    ...items.filter((i) => i.gutter),
  ];
}

/** `intentions` without the fallbacks the server's `actions` make redundant. */
export function withoutSuperseded(
  intentions: readonly ContributedIntention[],
  actions: readonly CodeAction[],
): ContributedIntention[] {
  return intentions.filter((i) => !i.supersededBy || !actions.some((a) => !a.disabledReason && i.supersededBy!(a)));
}

/**
 * How long ⌥↵ waits for the server's actions before showing the popup with a
 * progress row: the answer that arrives sooner appears at once (no flash), a
 * slower one no longer leaves the key without any feedback.
 */
export const INTENTIONS_POPUP_DELAY_MS = 100;

/** ⌥↵ */
export async function showIntentions(view: EditorView) {
  const state = view.state;
  // Local inspections need no language server.
  const local: ListPopupItem[] = [...spellingIntentions(view), ...contributedIntentions(view)];
  const anchor: PopupPoint = caretAnchor(view, state.selection.main.head);
  const resolved = new Map<CodeAction, Promise<CodeAction>>();
  const previews = new Map<string, CodeAction>();
  const itemsFor = (actions: CodeAction[]) => {
    const sorted = listedCodeActions(actions);
    const serverItems = actionItems(view, sorted, resolved);
    serverItems.forEach((item, i) => previews.set(item.id, sorted[i]!));
    return withInspectionControls(view, listedIntentions(view, [...local, ...serverItems]));
  };
  const preview = (item: ListPopupItem, signal: AbortSignal) => {
    const action = previews.get(item.id);
    return action ? intentionPreview(view, action, resolved, signal) : Promise.resolve(null);
  };

  // The popup is ours while `seq` is its sequence number; another popup took its place otherwise.
  let seq: number | null = null;
  // Escape (or a click elsewhere) closes it: a late answer must not reopen it.
  let dismissed = false;
  const ours = () => {
    const { popup, seq: current } = useLspPopup.getState();
    return seq !== null && popup?.kind === "list" && current === seq;
  };
  const display = (items: ListPopupItem[], busy: boolean) => {
    if (dismissed) return;
    if (ours()) {
      updatePopup("list", { items, busy });
      return;
    }
    // A popup the user opened meanwhile (another ⌥↵, a chooser) stays: only ours is replaced.
    if (seq !== null) return;
    openPopup({
      kind: "list",
      anchor,
      title: "Intentions",
      items,
      busy,
      preview,
      hasPreview: (item) => previews.has(item.id),
      previewSource: () => view.state.doc,
      themeClasses: view.themeClasses,
      onClose: () => {
        dismissed = true;
      },
    });
    seq = useLspPopup.getState().seq;
  };

  const timer = setTimeout(() => {
    // IDEA shows the list while it is still being filled; the rows found locally come first.
    // Without the gutter mark's, one of which would be selected: Enter meant for a fix must not remove a breakpoint.
    display(
      itemsFor([]).filter((i) => !i.gutter),
      true,
    );
  }, INTENTIONS_POPUP_DELAY_MS);

  const asked = new AbortController();
  try {
    let failure: unknown = null;
    // Like IDEA, only applicable intentions are listed (servers also report disabled refactorings).
    // The user waits for this answer: background requests to the same server give way.
    const [actions, found] = await Promise.all([
      foreground(() => fetchIntentions(view)).catch((e: unknown) => {
        failure = e;
        return null;
      }),
      contributedIntentionsAsync(view, asked.signal),
    ]);
    local.push(...withoutSuperseded(found, actions ?? []));
    clearTimeout(timer);
    const items = actions ? itemsFor(actions) : withInspectionControls(view, listedIntentions(view, local));
    if (!items.length) {
      if (ours()) closePopup();
      if (failure) throw failure;
      showHint(view, "No intentions available");
      return;
    }
    // The list is about the caret's context: an edit while it was being computed makes it stale.
    if (view.state.doc !== state.doc) {
      if (ours()) closePopup();
      return;
    }
    display(items, false);
  } catch (e) {
    clearTimeout(timer);
    if (ours()) closePopup();
    reportLspError(view, e, true);
  } finally {
    asked.abort();
  }
}

/** Runs the single matching action of `kind` (optionally filtered by title), or offers a choice. */
export async function runKindAction(
  view: EditorView,
  /** LSP `CodeActionKind` prefix; `""` for any kind. */
  kind: string,
  opts: {
    title?: RegExp;
    predicate?: (action: CodeAction) => boolean;
    whole?: boolean;
    range?: LanguageSemantics["generateRange"];
    none: string;
    label: string;
    compact?: boolean;
    actionIcon?: (action: CodeAction) => string;
    /**
     * Syntax-based fallback when the server offers no enabled action
     * (`empty`) or cannot answer; true when it handled the request.
     */
    fallback?: (reason: "notReady" | "error" | "empty") => Promise<boolean>;
    /** Rows listed before the server's actions (a language's own generators). */
    extraItems?: () => ListPopupItem[];
  },
) {
  let actions: CodeAction[];
  try {
    // An empty kind asks for every action (filtered by title only).
    actions = await foreground(() => fetchActions(view, kind ? [kind] : [], opts.whole, opts.range));
  } catch (e) {
    if (!isCancelled(e) && opts.fallback && (await opts.fallback(isUnavailable(e) ? "notReady" : "error"))) return;
    reportLspError(view, e, true);
    return;
  }
  try {
    if (kind) actions = actions.filter((a) => a.kind?.startsWith(kind) ?? false);
    if (opts.title) actions = actions.filter((a) => opts.title!.test(a.title));
    if (opts.predicate) actions = actions.filter(opts.predicate);
    const enabled = actions.filter((a) => !a.disabledReason);
    const extra = opts.extraItems?.() ?? [];
    if (!enabled.length && !extra.length) {
      if (opts.fallback && (await opts.fallback("empty"))) return;
      showHint(view, actions[0]?.disabledReason ?? noActionReason(view, opts.none));
      return;
    }
    if (enabled.length === 1 && !extra.length) {
      await applyCodeAction(view, enabled[0]!);
      return;
    }
    openPopup({
      kind: "list",
      anchor: caretAnchor(view, view.state.selection.main.head),
      title: opts.label,
      compact: opts.compact,
      items: [...extra, ...actionItems(view, enabled, undefined, opts.actionIcon)],
    });
  } catch (e) {
    reportLspError(view, e, true);
  }
}

/** Servers offer no refactorings over broken code; say so instead of a bare "cannot". */
function noActionReason(view: EditorView, none: string): string {
  const sel = view.state.selection.main;
  const from = view.state.doc.lineAt(sel.from).from;
  const to = view.state.doc.lineAt(sel.to).to;
  let error: string | null = null;
  forEachDiagnostic(view.state, (d, a, b) => {
    if (!error && d.severity === "error" && a <= to && b >= from) error = d.message;
  });
  return error ? `${none}: fix the error first (${error})` : none;
}

// ---------------------------------------------------------------------------
// Lightbulb

/**
 * Fixes and refactorings light the bulb; source actions (organize imports,
 * generate…) and server extras (gopls "Browse documentation") are offered on
 * almost every line and only appear in the ⌥↵ list.
 */
export function lightsBulb(a: CodeAction): boolean {
  const kind = a.kind ?? "";
  return !kind || kind === "quickassist" || /^(quickfix|refactor)(\.|$)/.test(kind);
}

interface Bulb {
  line: number;
  quickFix: boolean;
}

const setBulb = StateEffect.define<Bulb | null>();

const bulbField = StateField.define<Bulb | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setBulb)) return e.value;
    if (value && (tr.docChanged || tr.selection)) {
      const line = tr.state.doc.lineAt(tr.state.selection.main.head).number;
      return line === value.line && !tr.docChanged ? value : null;
    }
    return value;
  },
});

const bulbPlugin = ViewPlugin.fromClass(
  class {
    private lookup = debounce(() => void this.run(), 500);
    private asked: AbortController | null = null;
    constructor(private view: EditorView) {
      this.lookup();
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.selectionSet ||
        (u.focusChanged && u.view.hasFocus) ||
        u.transactions.some((tr) => tr.effects.some((e) => e.is(intentionsChanged)))
      ) {
        this.abortLookup();
        this.lookup();
      } else if (u.focusChanged) {
        this.lookup.cancel();
        this.abortLookup();
        // A blur dispatched from inside the update is not allowed.
        queueMicrotask(() => {
          if (!this.view.hasFocus && this.view.state.field(bulbField, false))
            this.view.dispatch({ effects: setBulb.of(null) });
        });
      }
    }
    private abortLookup() {
      this.asked?.abort();
      this.asked = null;
    }
    async run() {
      const doc = docOf(this.view);
      // As in IDEA, only the focused editor shows the bulb.
      if (!doc || doc.readOnly || !this.view.dom.isConnected || !this.view.hasFocus) return;
      const state = this.view.state;
      const typoFix = spellingIntentions(this.view).length > 0;
      const selection = state.selection.main;
      const ownFix = contributedQuickFixes(this.view, selection.from, selection.to).length > 0;
      this.asked?.abort();
      const asked = (this.asked = new AbortController());
      const found = contributedIntentionsAsync(this.view, asked.signal);
      const backoff = codeActionBackoff.active(doc.doc);
      let actions: CodeAction[] = [];
      if (!backoff) {
        try {
          actions = await fetchIntentions(this.view, asked.signal);
        } catch (e) {
          if (!asked.signal.aborted && isUnavailable(e)) codeActionBackoff.mark(doc.doc);
        }
      }
      const local = typoFix || ownFix || contributedIntentions(this.view).length > 0 || (await found).length > 0;
      if (
        asked.signal.aborted ||
        this.view.state.doc !== state.doc ||
        !this.view.state.selection.eq(state.selection) ||
        !this.view.hasFocus
      )
        return;
      const line = state.doc.lineAt(state.selection.main.head).number;
      const any = actions.some(lightsBulb) || local;
      let quickFix = false;
      if (any) {
        let lineError: boolean | null = null;
        const onErrorLine = () => {
          if (lineError === null) lineError = quickFixIcon(this.view) === "bulb-fix";
          return lineError === true;
        };
        if (ownFix && onErrorLine()) quickFix = true;
        else quickFix = fixesAnyError(actions, shownProblems(this.view), onErrorLine);
      }
      this.view.dispatch({ effects: setBulb.of(any ? { line, quickFix } : null) });
    }
    destroy() {
      this.lookup.cancel();
      this.abortLookup();
    }
  },
);

/**
 * New-UI bulb: floats at the start of the text on the caret line, or on the
 * line below / above when the caret line's text starts at the left edge; in
 * the gutter when none of them has room.
 */
const BULB_COLUMNS = 3;

export function bulbLine(
  state: EditorView["state"],
  line: number,
  avoidLine?: number,
): { line: number; gutter: boolean } {
  const doc = state.doc;
  const free = (n: number) => {
    if (n < 1 || n > doc.lines || n === avoidLine) return false;
    const text = doc.line(n).text;
    return text.length - text.trimStart().length >= BULB_COLUMNS || !text.trim();
  };
  for (const n of [line, line + 1, line - 1]) if (free(n)) return { line: n, gutter: false };
  return { line, gutter: true };
}

class FloatingBulb {
  dom: HTMLElement;
  private shown: Bulb | null = null;

  constructor(private view: EditorView) {
    this.dom = document.createElement("span");
    this.dom.className = "cm-lsp-bulb";
    this.dom.setAttribute("role", "button");
    this.dom.setAttribute("aria-label", "Show intentions");
    this.dom.style.display = "none";
    this.dom.appendChild(iconNode("bulb", 16));
    this.dom.appendChild(iconNode("bulb-fix", 16, "cm-lsp-bulb-fix-icon"));
    this.dom.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void showIntentions(this.view);
    });
    view.scrollDOM.appendChild(this.dom);
    view.scrollDOM.addEventListener("openidea-hover-actions", this.onInlineAction);
    this.place();
  }

  /** An hover action group asked for the anchor line; use the bulb's fallback. */
  private readonly onInlineAction = () => this.place();

  update(u: ViewUpdate) {
    const bulb = u.state.field(bulbField, false) ?? null;
    if (bulb !== this.shown || u.geometryChanged || u.viewportChanged) this.place();
  }

  private place() {
    const bulb = this.view.state.field(bulbField, false) ?? null;
    this.shown = bulb;
    if (!bulb || bulb.line > this.view.state.doc.lines || !editorPrefs().appearance.intentionBulb) {
      this.dom.style.display = "none";
      return;
    }
    const keys = shortcutLabel("code.showIntentions");
    this.dom.title = `Show intentions${keys ? ` (${keys})` : ""}`;
    this.dom.classList.toggle("cm-lsp-bulb-fix", bulb.quickFix);
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        const reserved = Number(view.scrollDOM.dataset.hoverActionLine);
        const at = bulbLine(view.state, bulb.line, Number.isFinite(reserved) ? reserved : undefined);
        const line = view.state.doc.line(at.line);
        const content = view.contentDOM.getBoundingClientRect();
        const scroller = view.scrollDOM.getBoundingClientRect();
        // The text row: the line's block also holds inline widgets above it (code vision).
        const coords = view.coordsAtPos(line.from, 1);
        const block = view.lineBlockAt(line.from);
        const textTop = coords ? coords.top - scroller.top : block.top + view.documentTop - scroller.top;
        return {
          top: textTop + view.scrollDOM.scrollTop,
          left: content.left - scroller.left + view.scrollDOM.scrollLeft + (at.gutter ? -20 : 4),
          height: coords ? coords.bottom - coords.top : block.height,
          gutter: at.gutter,
        };
      },
      write: ({ top, left, height, gutter }) => {
        this.dom.style.display = "";
        this.dom.classList.toggle("cm-lsp-bulb-gutter", gutter);
        this.dom.style.top = `${top}px`;
        this.dom.style.left = `${left}px`;
        this.dom.style.height = `${Math.min(height, this.view.defaultLineHeight)}px`;
      },
    });
  }

  destroy() {
    this.view.scrollDOM.removeEventListener("openidea-hover-actions", this.onInlineAction);
    this.dom.remove();
  }
}

const floatingBulb = ViewPlugin.fromClass(FloatingBulb);

export function intentionsExtension(): Extension {
  return [
    bulbField,
    bulbPlugin,
    floatingBulb,
    intentionProviders.of((view) => languageSemantics(docOf(view)?.language)?.intentions?.(view) ?? []),
    quickFixProviders.of(
      (view, from, to, problem) =>
        languageSemantics(docOf(view)?.language)?.quickFixes?.(view, from, to, problem) ?? [],
    ),
    asyncIntentionProviders.of(
      async (view, signal) => (await languageSemantics(docOf(view)?.language)?.asyncIntentions?.(view, signal)) ?? [],
    ),
  ];
}
