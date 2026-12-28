/**
 * Introduce Variable / Constant / Field / Parameter and Extract Method through
 * the language server, with IDEA's interaction around the server's edit:
 *  - with only a caret, the expression is chosen first (each candidate is
 *    highlighted while the chooser moves) and selected before the server is
 *    asked, so it extracts exactly that expression;
 *  - when the server offers both a "this occurrence" and an "all
 *    occurrences" variant, IDEA's "Multiple occurrences found" chooser picks;
 *  - after the edit the introduced name is renamed in place, with name
 *    suggestions from the expression (↑ / ↓).
 */
import { beginHistoryGroup, endHistoryGroup } from "@/editor/lsp/historyGroup";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { CodeAction, SyntaxNode } from "@/bindings";
import { isCancelled } from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { whenSynced } from "@/editor/api";
import { structure, type ExpressionAt } from "@/editor/structure";
import { docOf } from "@/editor/lsp/lsp";
import { offsetsToRange, rangeToOffsets } from "@/editor/lsp/positions";
import { showHint } from "@/editor/lsp/hint";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { applyCodeAction } from "@/editor/lsp/intentions";
import { putSuggestion, startInplaceRename, type Span } from "@/editor/lsp/inplaceRename";
import { clearTemporaryHighlight, highlightRanges } from "@/editor/lsp/tempHighlight";
import type { RefactoringId } from "./catalog";
import { expressionCandidates } from "./introduce";
import { showExpressionChooser } from "./expressionChooser";
import { findTextOccurrences } from "./occurrences";
import { isIdentifier, isKeyword, suggestNames, uniqueNames } from "./names";
import { tx } from "@/platform/i18n";
import { charAround } from "@/platform/codePoints";

/** Refactorings that take an expression (chosen first when nothing is selected). */
export const EXPRESSION_REFACTORINGS: ReadonlySet<RefactoringId> = new Set([
  "extractVariable",
  "extractConstant",
  "extractField",
  "extractParameter",
]);

/** Refactorings whose result is a new name renamed in place afterwards. */
const NAMING_REFACTORINGS: ReadonlySet<RefactoringId> = new Set([
  ...EXPRESSION_REFACTORINGS,
  "extractMethod",
  "extractInterface",
  "extractTypeAlias",
]);

export function introducesName(id: RefactoringId | null): boolean {
  return !!id && NAMING_REFACTORINGS.has(id);
}

// ---------------------------------------------------------------------------
// Postfix `.var` origin

/**
 * Editors whose next refactoring is a postfix `.var`: after naming the introduced
 * variable the caret goes to the statement end, as IDEA does. One-shot, consumed
 * at the entry of `runRefactoring` and threaded down to the in-place rename.
 */
const postfixIntroduce = new WeakSet<EditorView>();

/** Marks the introduce about to start in `view` as a postfix `.var`. */
export function markPostfixIntroduce(view: EditorView): void {
  postfixIntroduce.add(view);
}

export function consumePostfixIntroduce(view: EditorView): boolean {
  return postfixIntroduce.delete(view);
}

// ---------------------------------------------------------------------------
// Expression chooser

/**
 * With an empty selection: selects the expression at the caret (asking which
 * one when there are several) and then runs `then`. False when there is no
 * expression to choose (the caller goes on as before).
 */
export async function chooseExpressionFirst(view: EditorView, then: () => unknown): Promise<boolean> {
  const ctx = docOf(view);
  const sel = view.state.selection.main;
  if (!ctx || !sel.empty) return false;
  const support = await structure.support(ctx.language).catch(() => null);
  if (!support?.tree) return false;
  await whenSynced(view);
  const doc = view.state.doc;
  let at: ExpressionAt;
  try {
    at = await structure.expressionAt(ctx.doc, offsetsToRange(doc, sel.from, sel.to));
  } catch (e) {
    if (isCancelled(e)) return true;
    return false;
  }
  if (view.state.doc !== doc || !view.state.selection.main.eq(sel)) return true;
  const candidates = expressionCandidates(doc, at);
  if (!candidates.length) return false;
  const select = (node: SyntaxNode) => {
    if (view.state.doc !== doc) {
      showHint(view, "The document changed; invoke the refactoring again");
      return;
    }
    const { from, to } = rangeToOffsets(doc, node.range);
    view.dispatch({ selection: EditorSelection.range(from, to), scrollIntoView: true });
    view.focus();
    void then();
  };
  if (candidates.length === 1) {
    select(candidates[0]!);
    return true;
  }
  showExpressionChooser(view, doc, sel.head, candidates, select);
  return true;
}

// ---------------------------------------------------------------------------
// Occurrences chooser

const ALL_OCCURRENCES = /\b(all|every) (the )?occurrences?\b|\breplace all\b|\bincluding similar statements\b/i;

/** The single-occurrence / all-occurrences pair among a refactoring's actions, if the server offers both. */
export function occurrenceVariants(actions: readonly CodeAction[]): { one: CodeAction; all: CodeAction } | null {
  const all = actions.filter((a) => ALL_OCCURRENCES.test(a.title));
  const one = actions.filter((a) => !ALL_OCCURRENCES.test(a.title));
  return all.length === 1 && one.length === 1 ? { one: one[0]!, all: all[0]! } : null;
}

/**
 * IDEA's "Multiple occurrences found" for a server that offers both variants,
 * applying the single-occurrence one directly when the selected text occurs only once;
 * false when it does not (the caller applies / lists the actions as before).
 */
export function chooseOccurrences(
  view: EditorView,
  actions: readonly CodeAction[],
  id: RefactoringId,
  caretAfterCommit = false,
): boolean {
  const variants = occurrenceVariants(actions);
  if (!variants) return false;
  const state = view.state;
  const sel = state.selection.main;
  const text = state.sliceDoc(sel.from, sel.to);
  const occurrences = text.trim() ? findTextOccurrences(state.doc.toString(), 0, state.doc.length, text, 200) : [];
  const n = occurrences.length;
  if (n === 1) {
    void applyIntroduceAction(view, variants.one, id, caretAfterCommit);
    return true;
  }
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, sel.head),
    title: "Multiple occurrences found",
    items: [
      {
        id: "one",
        label: "Replace this occurrence only",
        onActive: () => highlightRanges(view, [{ from: sel.from, to: sel.to }]),
        run: () => applyIntroduceAction(view, variants.one, id, caretAfterCommit),
      },
      {
        id: "all",
        label: n > 1 ? tx`Replace all ${n} occurrences` : "Replace all occurrences",
        onActive: () => highlightRanges(view, n ? occurrences : [{ from: sel.from, to: sel.to }]),
        run: () => applyIntroduceAction(view, variants.all, id, caretAfterCommit),
      },
    ],
    onClose: () => clearTemporaryHighlight(view),
  });
  return true;
}

// ---------------------------------------------------------------------------
// The introduced name

const WORD = /[\p{L}\p{N}_$]/u;
const TOKEN = /[\p{L}_$][\p{L}\p{N}_$]*|\S/gu;

interface Token {
  text: string;
  from: number;
}

function tokens(text: string, offset: number): Token[] {
  return [...text.matchAll(TOKEN)].map((m) => ({ text: m[0], from: offset + m.index! }));
}

/**
 * The items of `a` and of `b` outside their longest common subsequence (compared by
 * `text`); null when the table would exceed `cells`.
 */
function unmatched<T extends { text: string }>(a: readonly T[], b: readonly T[], cells: number) {
  const n = a.length;
  const m = b.length;
  if (n * m > cells) return null;
  const lcs = new Uint32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[at(i, j)] =
        a[i]!.text === b[j]!.text ? lcs[at(i + 1, j + 1)]! + 1 : Math.max(lcs[at(i + 1, j)]!, lcs[at(i, j + 1)]!);
  const out = { a: [] as T[], b: [] as T[] };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.text === b[j]!.text) {
      i++;
      j++;
    } else if (j >= m || (i < n && lcs[at(i + 1, j)]! >= lcs[at(i, j + 1)]!)) out.a.push(a[i++]!);
    else out.b.push(b[j++]!);
  }
  return out;
}

/** Tokens of `after` that are not part of the longest common token subsequence with `before`. */
function insertedTokens(before: Token[], after: Token[]): Token[] {
  return unmatched(before, after, 4_000_000)?.b ?? after;
}

/** Names servers give new declarations before the user names them. */
const SERVER_DEFAULT =
  /^(new[A-Z_]\w*|NewType(?:_\d+)?|newLocal\w*|var_name\d*|fun_name\d*|extracted\w*|new_\w+|value\d*)$/;

/** Characters that end a type argument list's search: never inside `<...>`. */
const OUTSIDE_TYPE_ARGS = /[;=(){}&|\n]/;

/**
 * Whether `from` in `text` sits inside a `<...>` that closes on the same line — a
 * type argument, never an introduced name. A comparison's `<` has no matching `>`
 * before the expression ends, so it does not count.
 */
function insideTypeArgs(text: string, from: number): boolean {
  let depth = 0;
  let open = false;
  for (let i = from - 1; i >= 0 && !OUTSIDE_TYPE_ARGS.test(text[i]!); i--) {
    if (text[i] === ">" && text[i - 1] !== "-") depth++;
    else if (text[i] === "<" && depth-- === 0) {
      open = true;
      break;
    }
  }
  if (!open) return false;
  depth = 0;
  for (let i = from; i < text.length && !OUTSIDE_TYPE_ARGS.test(text[i]!); i++) {
    if (text[i] === "<") depth++;
    else if (text[i] === ">" && text[i - 1] !== "-" && depth-- === 0) return true;
  }
  return false;
}

/** A whole one-line import statement, trimmed: Java / Kotlin / Python, TypeScript, Go, Rust / PHP, C#, C / C++. */
const IMPORT_STATEMENT =
  /^(?:import\s+(?:static\s+)?[\w.]+(?:\.\*)?(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*\s*;?|from\s+[\w.]+\s+import\s+[\w ,*]+|import\s+(?:type\s+)?(?:[\w$*{}, ]+ from\s+)?["'][^"']+["'];?|import\s+(?:[\w.]+\s+)?"[^"]+"|(?:pub(?:\([^)]*\))?\s+)?use\s+[\w\\][\w:\\{}, *]*(?:\s+as\s+\w+)?\s*;|(?:global\s+)?using\s+(?:static\s+)?[\w.]+(?:\s*=\s*[\w.<>, ]+)?\s*;|#\s*include\s*[<"][^>"]+[>"])$/;
/** The first line of a multi-line import list, trimmed (`import React, {`, `from m import (`, `use a::{`, Go's `import (`). */
const IMPORT_LIST =
  /^(?:import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{|import\s+\(|from\s+[\w.]+\s+import\s*\(|(?:pub(?:\([^)]*\))?\s+)?use\s+[\w:\\]+::\{)$/;

/** The lines of `text` that belong to an import statement, multi-line lists included. */
function importLines(text: string): { from: number; text: string }[] {
  const out: { from: number; text: string }[] = [];
  let depth = 0;
  let previous = -1;
  for (let from = 0; from < text.length;) {
    const newline = text.indexOf("\n", from);
    const to = newline < 0 ? text.length : newline + 1;
    const line = text.slice(from, to);
    // A trailing `# …` / `// …` comment may hold brackets.
    const code = line
      .trimEnd()
      .replace(/\s(?:#|\/\/).*$/, "")
      .trim();
    const list = depth > 0 || IMPORT_LIST.test(code);
    if (list || IMPORT_STATEMENT.test(code) || (!code && out.at(-1)?.from === previous)) {
      // A blank line after an import goes with it: servers add one with a new import group.
      out.push({ from, text: line });
      if (list) for (const c of code) depth += c === "(" || c === "{" ? 1 : c === ")" || c === "}" ? -1 : 0;
      depth = Math.max(depth, 0);
    }
    previous = from;
    from = to;
  }
  return out;
}

/** The import lines of each side that the other side does not have, by a line diff of the two import lists. */
function changedImports(before: string, after: string) {
  const changed = unmatched(importLines(before), importLines(after), 1_000_000);
  return { before: changed?.a ?? [], after: changed?.b ?? [] };
}

/** `text` without `lines`, and a map from offsets in the result back to `text`. */
function withoutLines(text: string, lines: readonly { from: number; text: string }[]) {
  let out = "";
  let from = 0;
  const cuts: { at: number; removed: number }[] = [];
  for (const l of lines) {
    out += text.slice(from, l.from);
    cuts.push({ at: out.length, removed: (cuts.at(-1)?.removed ?? 0) + l.text.length });
    from = l.from + l.text.length;
  }
  out += text.slice(from);
  const original = (offset: number) => {
    let removed = 0;
    for (const c of cuts) {
      if (c.at > offset) break;
      removed = c.removed;
    }
    return offset + removed;
  };
  return { text: out, original };
}

/**
 * The name a refactoring introduced, and every place the edit wrote it, from
 * the text before and after (servers may apply the edit through a command,
 * so the edit itself is not always known). Null when no new name appears at
 * least twice (declaration and use).
 *
 * A postfix `.var` on a whole statement is the exception: the introduced name
 * appears only in the declaration (`HashMap<Object, Object> map = new …;`).
 * Type arguments such as `Object` must not be mistaken for it — they are
 * inside `<...>` and the real name sits immediately before `=`.
 *
 * A server may instead rename a local to a receiver's property, as pylsp-rope's
 * "Convert local variable to field" does (`price` → `self.price`): the inserted
 * receiver is not the introduced name, the field after the dot is, and one
 * occurrence is enough.
 */
export function introducedName(before: string, after: string): { name: string; spans: Span[] } | null {
  // A server may also import the declared type (`import java.util.Set;` + `Set entrySet = …`).
  // The type is then new twice too, and the import would stretch the changed region over
  // everything between it and the edit: find the name in the code without the changed imports.
  const imports = changedImports(before, after);
  if (!imports.after.length && !imports.before.length) return introducedNameIn(before, after);
  const code = withoutLines(after, imports.after);
  // Not found there: the name is the imported one itself or not new, never a type the edit imported.
  const found = introducedNameIn(withoutLines(before, imports.before).text, code.text);
  if (!found) return null;
  return {
    name: found.name,
    spans: found.spans.map((s) => {
      const from = code.original(s.from);
      return { from, to: from + s.to - s.from };
    }),
  };
}

function introducedNameIn(before: string, after: string): { name: string; spans: Span[] } | null {
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before[start] === after[start]) start++;
  let end = 0;
  while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  // Whole words at both ends of the changed region.
  while (start > 0 && WORD.test(charAround(after, start - 1))) start--;
  let afterTo = after.length - end;
  let beforeTo = before.length - end;
  while (afterTo < after.length && WORD.test(charAround(after, afterTo))) {
    afterTo++;
    beforeTo++;
  }
  const inserted = insertedTokens(
    tokens(before.slice(start, beforeTo), start),
    tokens(after.slice(start, afterTo), start),
  );
  const byName = new Map<string, Span[]>();
  for (const t of inserted) {
    if (!WORD.test(t.text[0]!) || !isIdentifier(t.text) || isKeyword(t.text)) continue;
    // A type argument (`<Object, Object>`) is inserted twice but is not the new name.
    if (insideTypeArgs(after, t.from)) continue;
    let list = byName.get(t.text);
    if (!list) byName.set(t.text, (list = []));
    list.push({ from: t.from, to: t.from + t.text.length });
  }
  // pylsp-rope's "Convert local variable to field" renames a local to `receiver.name`
  // (`price` → `self.price`): the receiver (`self`, `cls`, …) is what the edit inserts,
  // the field is the property after the dot. Name the field, never the receiver
  // (renaming `self` would give `price.price`); differing properties are ambiguous, so refuse.
  const receiverProperty = (to: number) => {
    if (after[to] !== ".") return null;
    const match = /^([\p{L}_$][\p{L}\p{N}_$]*)/u.exec(after.slice(to + 1));
    return match ? { name: match[1]!, from: to + 1, to: to + 1 + match[1]!.length } : null;
  };
  const receiverFields = (spans: readonly Span[]): { name: string; spans: Span[] } | null => {
    const props = spans.map((s) => receiverProperty(s.to));
    const name = props[0]?.name;
    if (!name || props.some((p) => p?.name !== name)) return null;
    return { name, spans: props.map((p) => ({ from: p!.from, to: p!.to })) };
  };
  let best: { name: string; spans: Span[] } | null = null;
  const score = (name: string, spans: Span[]) => (SERVER_DEFAULT.test(name) ? 1000 : 0) + spans.length;
  for (const [name, spans] of byName) {
    if (spans.length < 2) continue;
    if (!best || score(name, spans) > score(best.name, best.spans)) best = { name, spans };
  }
  // The inserted name is only ever a receiver qualifier (`cls.name`).
  if (best && best.spans.every((s) => after[s.to] === ".")) return receiverFields(best.spans);
  if (!best) {
    // `self` and `this` are keywords and never enter `byName`; the inserted identifiers
    // are only receivers, once (or several times for the same field).
    const receivers = inserted
      .filter((t) => WORD.test(t.text[0]!) && isIdentifier(t.text))
      .map((t) => ({ from: t.from, to: t.from + t.text.length }))
      .filter((s) => receiverProperty(s.to) !== null);
    if (receivers.length) return receiverFields(receivers);
  }
  // A whole-statement `.var` writes the new name once, in its declaration (`T name = …;`).
  if (!best)
    for (const [name, spans] of byName) {
      if (spans.length === 1 && /^\s*=(?!=)/.test(after.slice(spans[0]!.to, afterTo))) {
        best = { name, spans };
        break;
      }
    }
  if (!best) return null;
  // The server picked a name free in scope, so every plain (non-member) use in the changed
  // region is the new one; the token alignment alone may pair one with an old member name.
  const name = best.name;
  const spans: Span[] = [];
  for (const t of tokens(after.slice(start, afterTo), start)) {
    if (t.text !== name) continue;
    const lead = after.slice(Math.max(0, t.from - 2), t.from);
    if (/(\.|->|::)\s*$/.test(lead) && !best.spans.some((s) => s.from === t.from)) continue;
    spans.push({ from: t.from, to: t.from + name.length });
  }
  return { name, spans };
}

async function nameSuggestions(view: EditorView, id: RefactoringId, expression: { kind: string; text: string } | null) {
  const ctx = docOf(view);
  if (!ctx || !expression || !EXPRESSION_REFACTORINGS.has(id)) return [];
  const raw = suggestNames({ ...expression, language: ctx.language, constant: id === "extractConstant" });
  if (!raw.length) return [];
  return uniqueNames(raw, async (name) => {
    const found = await structure.identifiers(ctx.doc, name);
    return found.some((o) => !o.qualified);
  });
}

async function expressionInfo(view: EditorView): Promise<{ kind: string; text: string } | null> {
  const ctx = docOf(view);
  const sel = view.state.selection.main;
  if (!ctx || sel.empty) return null;
  const text = view.state.sliceDoc(sel.from, sel.to);
  try {
    const at = await structure.expressionAt(ctx.doc, offsetsToRange(view.state.doc, sel.from, sel.to));
    return { kind: at.exact && at.expression ? at.expression.kind : "", text };
  } catch {
    return { kind: "", text };
  }
}

async function docChange(view: EditorView, before: EditorView["state"]["doc"], ms = 1500): Promise<boolean> {
  for (let waited = 0; waited < ms && view.state.doc === before; waited += 20)
    // oxlint-disable-next-line no-await-in-loop -- polling with early exit once the document changes
    await new Promise((r) => setTimeout(r, 20));
  return view.state.doc !== before;
}

/**
 * Applies a server extract / introduce action, then renames the introduced
 * name in place (as IDEA does), with name suggestions for an expression.
 */
export async function applyIntroduceAction(
  view: EditorView,
  action: CodeAction,
  id: RefactoringId,
  caretAfterCommit = false,
): Promise<void> {
  const expression = await expressionInfo(view);
  // The server's edit, its reformatting and the rename undo as one step, as in IDEA.
  beginHistoryGroup(view);
  let renaming = false;
  try {
    renaming = await introduce(view, action, id, expression, caretAfterCommit);
  } finally {
    if (!renaming) endHistoryGroup(view, "refactor.introduce");
  }
}

/** True when an in-place rename of the introduced name started (it closes the history group). */
async function introduce(
  view: EditorView,
  action: CodeAction,
  id: RefactoringId,
  expression: Awaited<ReturnType<typeof expressionInfo>>,
  caretAfterCommit: boolean,
): Promise<boolean> {
  const before = view.state.doc;
  await applyCodeAction(view, action);
  if (!(await docChange(view, before))) return false;
  // The server's edit may arrive in more than one transaction.
  await new Promise((r) => setTimeout(r, 30));
  const doc = view.state.doc;
  const found = introducedName(before.toString(), doc.toString());
  if (!found) return false;
  const suggestions = await nameSuggestions(view, id, expression).catch(() => [] as string[]);
  if (view.state.doc !== doc) return false;
  const caret = view.state.selection.main.head;
  // The occurrence at the caret (where the expression was), else the declaration.
  const primary = found.spans.find((s) => s.from <= caret && caret <= s.to) ?? found.spans[0]!;
  const others = found.spans.filter((s) => s !== primary);
  const keys = shortcutLabel("refactor.rename");
  const names = suggestions.includes(found.name) ? suggestions : [...suggestions, found.name];
  view.focus();
  startInplaceRename(view, {
    primary,
    others,
    suggestions: names.length > 1 ? names : undefined,
    hint: keys ? tx`Press ${keys} to show dialog with more options` : "↵ to finish, Esc to keep the name",
    caretAfterCommit,
    commit: (name) => renameIntroduced(view, [primary, ...others], found.name, name),
    dialog: (typed) =>
      openPopup({
        kind: "rename",
        anchor: caretAnchor(view, primary.from),
        title: tx`Rename '${found.name}'`,
        initial: typed,
        suggestions: names,
        onSubmit: (name) => renameIntroduced(view, [primary, ...others], found.name, name),
      }),
    onEnd: () => endHistoryGroup(view, "refactor.introduce"),
  });
  // As in IDEA the best suggestion replaces the server's placeholder name right away.
  if (suggestions[0] && suggestions[0] !== found.name) putSuggestion(view, suggestions[0]);
  return true;
}

/** Writes `name` over the introduced name's occurrences (the session restored `current` there). */
export function renameIntroduced(view: EditorView, spans: readonly Span[], current: string, name: string) {
  if (!name || name === current) return;
  if (!isIdentifier(name) || isKeyword(name, docOf(view)?.language)) {
    showHint(view, `'${name}' is not a valid name; kept '${current}'`, { tone: "warning" });
    return;
  }
  const state = view.state;
  if (spans.some((s) => s.to > state.doc.length || state.sliceDoc(s.from, s.to) !== current)) {
    showHint(view, "The document changed; the name was not applied");
    return;
  }
  view.dispatch({
    changes: spans.map((s) => ({ ...s, insert: name })),
    userEvent: "refactor.rename",
    scrollIntoView: true,
  });
}
