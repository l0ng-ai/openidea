/**
 * Editor side of live templates and postfix completion: Tab expansion,
 * ⌘J template lookup, Surround With chooser, completion source and snippet
 * application / field navigation.
 */
import {
  closeCompletion,
  completionStatus,
  hasNextSnippetField,
  hasPrevSnippetField,
  nextSnippetField,
  pickedCompletion,
  prevSnippetField,
  snippetKeymap,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Line,
  type Text,
} from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { executeAction, executeActionQuietly, getAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import {
  activeEditor,
  focusedDiffPane,
  offsetToPos,
  posToOffset,
  whenSynced,
  type EditorDocContext,
} from "@/editor/api";
import { getContext } from "@/platform/context";
import { structure, type StructuralRanges } from "@/editor/structure";
import { showHint } from "@/editor/lsp/hint";
import { lazyFunction } from "@/platform/lazyFunction";
import { consumePostfixIntroduce, markPostfixIntroduce } from "@/editor/refactor/postfixIntroduce";
import {
  bodyFromText,
  calledFunctions,
  dedentSelection,
  expandTemplate,
  applicableTemplates,
  usesSelection,
  type LiveTemplate,
} from "./live/model";
import { jsonSurroundTarget } from "./live/jsonSurround";
import { jsonSurrounders, surroundedText, surroundEntries, surroundersFor, type Surrounder } from "./live/surrounders";
import { liveTemplates, newTemplateId, saveTemplate, useLiveTemplateOptions } from "./live/store";
import { inCommentOrString, templateFunctions } from "./editorContext";
import { pythonTemplateContexts } from "./live/python";
import {
  candidatesFor,
  findPostfixTarget,
  needsParentheses,
  postfixTemplatesFor,
  type PostfixTarget,
  type PostfixTemplate,
} from "./postfix/model";
import { usePostfixSettings } from "./postfix/store";
import { showChooser, type ChooserItem } from "./popup/store";
import { promptAbbreviation } from "./emmet/abbreviationPrompt";
import { expandEmmetAtCaret, isJsxRange, surroundSyntax } from "./emmet/editor";
import { hasEmmet, JSX_LANGUAGES, loadEmmet, wrapWithAbbreviation, type EmmetSyntax } from "./emmet/model";
import { useEmmetSettings, type EmmetExpandKey } from "./emmet/store";
import { isJsonLanguage } from "@/editor/core/copyReference";
import { readClipboardPlainText } from "@/platform/clipboard";
import {
  applySnippet,
  escapeSnippet,
  hasLinkedSnippetField,
  nextLiveSnippetField,
  snippetFieldMoved,
} from "@/editor/core/cm/linkedSnippet";
import { VERBATIM_BREAK } from "@/editor/core/cm/snippetBraces";
import { commandEndLine, stringContinuationLines } from "@/editor/core/cm/reformatOnBrace";
import { charAround } from "@/platform/codePoints";
import { tx } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { knownUser, loadUserName } from "./userName";
import { templateDoc } from "./target";

const hoistRefusal = lazyFunction(() => import("@/editor/refactor/introduce"), "hoistRefusal");

/**
 * Language-data key under which the template completion source is published.
 * The LSP completion uses `override`, so it must merge sources found under
 * this key (`state.languageDataAt<CompletionSource>(EXTRA_COMPLETION_KEY, pos)`).
 */
const EXTRA_COMPLETION_KEY = "openideaCompletion";

/**
 * Language-data key for a lookup restricted to one source: `(state) =>
 * CompletionSource | null`. While one returns a source, the LSP completion
 * queries only that source (⌘J lists live templates only).
 */
export const EXCLUSIVE_COMPLETION_KEY = "openideaExclusiveCompletion";

async function readClipboard(): Promise<string> {
  try {
    return await readClipboardPlainText();
  } catch {
    return "";
  }
}

function needsClipboard(t: Pick<LiveTemplate, "variables">): boolean {
  return (t.variables ?? []).some((v) =>
    [v.expression, v.defaultValue].some((e) => e && calledFunctions(e).includes("clipboard")),
  );
}

export interface ExpandOptions {
  /** Text for `$SELECTION$` and the indentation of its first line. */
  selection?: string;
  selectionIndent?: string;
  predefined?: Record<string, string>;
  expression?: string;
}

interface TemplateSite {
  from: number;
  to: number;
}

function expansionAt(
  state: EditorState,
  t: Pick<LiveTemplate, "body" | "variables">,
  from: number,
  clipboard: string,
  user: string,
  opts: ExpandOptions,
) {
  const { path, language } = state.facet(templateDoc);
  return expandTemplate(t, {
    fns: templateFunctions({
      state,
      pos: from,
      path,
      language,
      clipboard,
      user,
      expression: opts.expression,
    }),
    selection: opts.selection,
    selectionIndent: opts.selectionIndent,
    predefined: opts.predefined,
  });
}

async function expandAtSites(
  view: EditorView,
  t: Pick<LiveTemplate, "body" | "variables">,
  sites: readonly TemplateSite[],
  opts: ExpandOptions = {},
): Promise<void> {
  const state = view.state;
  let clipboard = "";
  let user = knownUser();
  if (needsClipboard(t) || user === null) {
    const [clip, name] = await Promise.all([needsClipboard(t) ? readClipboard() : "", user ?? loadUserName()]);
    clipboard = clip;
    user = name;
  }
  if (view.state.doc !== state.doc || !view.state.selection.eq(state.selection) || view.state.readOnly) return;
  let expansions = sites.map(({ from }) => expansionAt(state, t, from, clipboard, user, opts));
  if (sites.length > 1) {
    // A variable stays editable everywhere if any caret needs it as a tab stop.
    const editable = new Set(expansions.flatMap((e) => e.fields));
    if (expansions.some((e) => e.fields.length !== editable.size)) {
      const variables = t.variables?.map((v) => (editable.has(v.name) ? { ...v, skipIfDefined: false } : v));
      expansions = sites.map(({ from }) => expansionAt(state, { ...t, variables }, from, clipboard, user, opts));
    }
  }
  const exp = expansions[0]!;
  applySnippet(
    view,
    sites.map((site, i) => ({ ...site, snippet: expansions[i]!.snippet })),
  );
  if (view.state.field(fieldCompletion, false) !== undefined)
    view.dispatch({ effects: setFieldCompletion.of(exp.completing) });
  if (exp.completeFirst) setTimeout(() => startCompletion(view), 0);
}

/** Replaces `from..to` with the expanded template and activates its tab stops. */
export async function expandInto(
  view: EditorView,
  t: Pick<LiveTemplate, "body" | "variables">,
  from: number,
  to: number,
  opts?: ExpandOptions,
): Promise<void> {
  return expandAtSites(view, t, [{ from, to }], opts);
}

/** Per field of the last expanded template: whether it asks for completion (`complete()`, `dbObjectName()`…). */
const setFieldCompletion = StateEffect.define<readonly boolean[]>();
const fieldCompletion = StateField.define<readonly boolean[]>({
  create: () => [],
  update: (value, tr) => tr.effects.find((e) => e.is(setFieldCompletion))?.value ?? value,
});

/** Moving to a field that asks for completion opens it, as IDEA does. */
const completeOnFieldMove = EditorView.updateListener.of((u) => {
  if (u.docChanged) return;
  const flags = u.state.field(fieldCompletion);
  const field = u.transactions.map((tr) => snippetFieldMoved(tr)).findLast((i) => i !== undefined);
  if (field == null || !flags[field]) return;
  setTimeout(() => {
    if (u.view.state.selection === u.state.selection) startCompletion(u.view);
  }, 0);
});

const unlessLookup =
  (cmd: Command): Command =>
  (view) =>
    completionStatus(view.state) === "active" ? false : cmd(view);

/** Whether a linked or CodeMirror snippet is active with fields still to visit. */
function snippetActive(state: EditorState): boolean {
  return (
    hasNextSnippetField(state) ||
    hasPrevSnippetField(state) ||
    hasLinkedSnippetField(state, 1) ||
    hasLinkedSnippetField(state, -1)
  );
}

/**
 * Whether the active snippet came from a live template or Emmet, where Enter moves to the
 * next field. A completion's snippet (an LSP `<tag>$1</tag>$0`) keeps Enter for new lines.
 */
const templateSnippet = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => {
    if (!snippetActive(tr.state)) return false;
    return snippetFieldMoved(tr) === 0 && tr.docChanged ? !tr.annotation(pickedCompletion) : value;
  },
});

/** Tab moves to the next field; Enter too in templates (the lookup's while it is open). */
const templateFieldKeys = snippetKeymap.of([
  { key: "Tab", run: unlessLookup(nextSnippetField), shift: prevSnippetField },
  {
    key: "Enter",
    run: unlessLookup((view) => view.state.field(templateSnippet, false) === true && nextSnippetField(view)),
  },
  { key: "Escape", run: escapeSnippet },
]);

// ---------------------------------------------------------------------------
// Live templates

const ABBREV_BEFORE = /[\w$!#@.-]+$/;

/** The abbreviation candidate before the caret (stops at `.` so `x.if` isn't one). */
export function wordBefore(state: EditorState, pos: number): { from: number; text: string } | null {
  const line = state.doc.lineAt(pos);
  const m = ABBREV_BEFORE.exec(state.sliceDoc(line.from, pos));
  if (!m) return null;
  let text = m[0];
  const dot = text.lastIndexOf(".");
  if (dot >= 0) text = text.slice(dot + 1);
  if (!text) return null;
  return { from: pos - text.length, text };
}

/**
 * Language-data key under which features report finer template contexts at a
 * position: `(state, pos, inComment?) => readonly string[]` (e.g. SQL `sql-statement`).
 */
export const TEMPLATE_CONTEXT_KEY = "openideaTemplateContexts";

type ContextProvider = (state: EditorState, pos: number, inComment?: boolean) => readonly string[];

export function templatesAt(state: EditorState, pos: number): LiveTemplate[] {
  const { language } = state.facet(templateDoc);
  const inComment = inCommentOrString(state, pos);
  const contexts = state
    .languageDataAt<ContextProvider>(TEMPLATE_CONTEXT_KEY, pos)
    .flatMap((f) => f(state, pos, inComment));
  if (language === "csharp" && useProject.getState().project?.unity) contexts.push("unity-csharp");
  return applicableTemplates(liveTemplates(), language, { inCommentOrString: inComment, contexts });
}

/** Find corresponding replacement ranges for the primary caret's prefix. */
function templateSites(state: EditorState, from: number, to: number): TemplateSite[] | null {
  if (state.selection.ranges.length === 1) return [{ from, to }];
  if (state.selection.main.head !== to) return null;
  const prefix = state.sliceDoc(from, to);
  const sites: TemplateSite[] = [];
  for (const range of state.selection.ranges) {
    if (!range.empty) return null;
    const word = wordBefore(state, range.head);
    if ((word?.text ?? "") !== prefix) return null;
    const start = word?.from ?? range.head;
    if (state.sliceDoc(start - 1, start) === ".") return null;
    sites.push({ from: start, to: range.head });
  }
  return sites;
}

function templatesForSites(state: EditorState, sites: readonly TemplateSite[]): LiveTemplate[] {
  const [first, ...rest] = sites;
  const otherIds = rest.map(({ to }) => new Set(templatesAt(state, to).map(({ id }) => id)));
  return templatesAt(state, first!.to).filter((t) => !usesSelection(t.body) && otherIds.every((ids) => ids.has(t.id)));
}

export function caretAnchor(view: EditorView): { x: number; y: number } {
  let c: { left: number; bottom: number } | null = null;
  try {
    c = view.coordsAtPos(view.state.selection.main.head);
  } catch {
    // no layout (tests)
  }
  if (c) return { x: c.left, y: c.bottom };
  const r = view.dom.getBoundingClientRect();
  return { x: r.left + 40, y: r.top + 40 };
}

function chooseTemplate(
  view: EditorView,
  title: string,
  list: LiveTemplate[],
  filter: string,
  onPick: (t: LiveTemplate) => void,
) {
  showChooser({
    title,
    anchor: caretAnchor(view),
    filter,
    filterable: true,
    emptyText: "No matching templates",
    items: list.map((t) => ({ key: t.id, label: t.abbrev, detail: t.description, search: t.description })),
    onPick: (item) => {
      const t = list.find((x) => x.id === item.key);
      view.focus();
      if (t) onPick(t);
    },
    onCancel: () => view.focus(),
  });
}

export function expandLiveTemplateAtCaret(view: EditorView): boolean {
  const { state } = view;
  const { main } = state.selection;
  if (!main.empty) return false;
  const word = wordBefore(state, main.head);
  if (!word || state.sliceDoc(word.from - 1, word.from) === ".") return false;
  const sites = templateSites(state, word.from, main.head);
  if (!sites) return false;
  const list = templatesForSites(state, sites).filter((t) => t.abbrev === word.text);
  if (!list.length) return false;
  const apply = (t: LiveTemplate) => {
    if (view.state.doc === state.doc && view.state.selection.eq(state.selection)) void expandAtSites(view, t, sites);
  };
  if (list.length === 1) apply(list[0]!);
  else chooseTemplate(view, "Choose Template", list, "", apply);
  return true;
}

/** Whether the open (or opening) lookup is ⌘J's template-only one. */
const setTemplateLookup = StateEffect.define<boolean>();
const templateLookup = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setTemplateLookup) ? e.value : v), value),
});

const endTemplateLookup = EditorView.updateListener.of((u) => {
  if (!u.state.field(templateLookup) || completionStatus(u.startState) === null || completionStatus(u.state) !== null)
    return;
  queueMicrotask(() => {
    if (u.view.state.field(templateLookup) && completionStatus(u.view.state) === null)
      u.view.dispatch({ effects: setTemplateLookup.of(false) });
  });
});

/** Live templates applicable at `pos` as lookup items replacing the word before it. */
function liveTemplateOptions(
  state: EditorState,
  pos: number,
  word: { from: number; text: string } | null,
): CompletionResult | null {
  const sites = templateSites(state, word?.from ?? pos, pos);
  if (!sites) return null;
  const list = templatesForSites(state, sites);
  if (!list.length) return null;
  return {
    from: word?.from ?? pos,
    // IDEA: the description right-aligned, an exact abbreviation first.
    options: list.map((t) => ({
      label: t.abbrev,
      typeText: t.description,
      type: "snippet",
      preferExact: true,
      boost: word && t.abbrev === word.text ? 5 : -5,
      apply: (view: EditorView, _c: Completion, from: number, to: number) => {
        const current = templateSites(view.state, from, to);
        if (current && templatesForSites(view.state, current).some(({ id }) => id === t.id))
          void expandAtSites(view, t, current);
      },
    })),
    validFor: /^[\w$!#@-]*$/,
  };
}

/** Postfix templates applicable at `pos` as lookup items replacing the key after the dot. */
function postfixLookupOptions(state: EditorState, pos: number): CompletionResult | null {
  const found = postfixAt(state, pos);
  if (!found || !found.templates.length) return null;
  const { target } = found;
  return {
    from: target.dot + 1,
    options: found.templates.map((t) => ({
      label: t.key,
      typeText: t.description,
      type: "snippet",
      preferExact: true,
      boost: target.key !== "" && t.key === target.key ? 5 : -5,
      apply: (view: EditorView) => {
        const now = findPostfixTarget(
          view.state,
          view.state.selection.main.head,
          view.state.facet(templateDoc).language,
        );
        applyPostfix(view, t, now ? { ...now, end: view.state.selection.main.head } : target);
      },
    })),
    validFor: /^\w*$/,
  };
}

const templateLookupSource: CompletionSource = ({ state, pos }) => {
  const word = wordBefore(state, pos);
  const afterDot = word ? state.sliceDoc(word.from - 1, word.from) === "." : state.sliceDoc(pos - 1, pos) === ".";
  // After a dot the postfix templates that fit the expression are the ones that apply.
  if (afterDot) {
    const postfix = postfixLookupOptions(state, pos);
    if (postfix) return postfix;
  }
  const prefix = word && !afterDot ? word : null;
  return liveTemplateOptions(state, pos, prefix);
};

/**
 * ⌘J: a completion lookup of the templates applicable here, filtered by the
 * word before the caret; typing keeps filtering it.
 */
export function insertLiveTemplate(view: EditorView) {
  closeCompletion(view);
  view.dispatch({ effects: setTemplateLookup.of(true) });
  if (!startCompletion(view)) view.dispatch({ effects: setTemplateLookup.of(false) });
}

/**
 * The whole lines of the statement (or member) at a caret on `line` when it
 * spans several lines, from the tree-sitter structure service; `null` when the
 * statement is a single line, broken, or shares its lines with other code.
 */
export function multiLineStatement(
  state: EditorState,
  r: StructuralRanges | null,
): { from: number; to: number } | null {
  if (!r) return null;
  const span = (n: NonNullable<StructuralRanges["statement"]>) => ({
    from: posToOffset(state.doc, n.range.start),
    to: posToOffset(state.doc, n.range.end),
  });
  const stmt = r.statement && span(r.statement);
  const decl = r.declaration && span(r.declaration);
  const useStatement = !!stmt && (!decl || (decl.from <= stmt.from && stmt.to <= decl.to));
  const node = useStatement ? r.statement : r.declaration;
  const s = useStatement ? stmt : decl;
  if (!node || !s || node.hasError) return null;
  const first = state.doc.lineAt(s.from);
  const last = state.doc.lineAt(s.to);
  if (first.number === last.number) return null;
  if (state.sliceDoc(first.from, s.from).trim() || !/^\s*;?\s*$/.test(state.sliceDoc(s.to, last.to))) return null;
  return { from: first.from, to: last.to };
}

/** The statement range Surround With uses for a caret (no selection), if the structure service knows it. */
export async function surroundTarget(
  view: EditorView,
  ctx: EditorDocContext,
): Promise<{ from: number; to: number } | null> {
  const state = view.state;
  if (!state.selection.main.empty || state.selection.ranges.length > 1) return null;
  try {
    if (!(await structure.support(ctx.language)).tree) return null;
    await whenSynced(view);
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    const r = await structure.structuralRanges(ctx.doc, offsetToPos(view.state.doc, line.from));
    return view.state.doc === state.doc ? multiLineStatement(view.state, r) : null;
  } catch {
    return null;
  }
}

/** The Ruby heredocs opened on `line`: the numbers of their first and last lines. `<<~` ones are `dedented`. */
function heredocs(doc: Text, line: Line): { first: number; last: number; dedented: boolean }[] {
  const out: { first: number; last: number; dedented: boolean }[] = [];
  let end = line.number;
  // Strings and comments are matched first, so that a `<<` in them doesn't count.
  const tokens =
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:^|\s)#.*|<<([~-]?)(?:(["'`])(.+?)\2|([\p{L}_][\p{L}\p{N}_]*))/gu;
  for (const [, dash, , quoted, bare] of line.text.matchAll(tokens)) {
    const id = quoted ?? bare;
    if (!id) continue;
    for (let n = end + 1; n <= doc.lines; n++) {
      const next = doc.line(n).text;
      if ((dash ? next.trimStart() : next) !== id) continue;
      out.push({ first: end + 1, last: n, dedented: dash === "~" });
      end = n;
      break;
    }
  }
  return out;
}

/** Languages that leave the indentation of a multi-line string out of its value, so it moves with the code. */
const DEDENTED_STRINGS = new Set(["java", "swift", "yaml"]);

/** The brackets that end a Ruby `%w[…]`; other delimiters end it themselves. */
const CLOSING: Record<string, string> = { "[": "]", "(": ")", "{": "}", "<": ">" };

/** Whether the line break at `pos`, inside a string, is followed by space that isn't part of the string's value. */
function skipsIndent(state: EditorState, tree: Tree, pos: number, language: string): boolean {
  const { name } = tree.resolveInner(pos, 1);
  if (language === "rust" && name !== "RawString") return /\\*$/.exec(state.doc.lineAt(pos).text)![0].length % 2 === 1;
  if (!/AttributeValue$/.test(name)) return false;
  // Markup embedded in a string is its text.
  for (let node: SyntaxNode | null = tree.resolve(pos, 1); node; node = node.parent)
    if (/String|Heredoc/.test(node.name)) return false;
  return true;
}

/**
 * `from..to` for a template that re-indents it, where the lines that start inside a multi-line string
 * stay as they are: their indentation is part of the value.
 */
function reindentableText(state: EditorState, from: number, to: number): string {
  const { doc } = state;
  const text = doc.sliceString(from, to);
  const { language } = state.facet(templateDoc);
  const first = doc.lineAt(from);
  const last = doc.lineAt(to).number;
  if (first.number === last || DEDENTED_STRINGS.has(language)) return text;
  const kept = new Set(stringContinuationLines(state, Math.max(0, first.from - 1), to));
  // Lines of the string's own text are what is being changed.
  if (kept.has(first.number) && !doc.sliceString(first.from, from).trim()) return text;
  const tree = ensureSyntaxTree(state, to, 50) ?? syntaxTree(state);
  for (const n of kept) if (skipsIndent(state, tree, doc.line(n).from - 1, language)) kept.delete(n);
  if (language === "shellscript") {
    // `"a"\` joins the next line's text to the word, unless that is indented.
    for (let n = first.number; n < last; n++)
      if (/[^\s\\](?:\\\\)*\\$/.test(doc.line(n).text) && /^\S/.test(doc.line(n + 1).text)) kept.add(n + 1);
  }
  if (language === "ruby") {
    for (let n = first.number; n <= last; n++) {
      if (kept.has(n)) continue;
      const words = /%[wi]([[({<|!/])[^\])}>|!/]*$/i.exec(doc.line(n).text);
      if (words) {
        const close = CLOSING[words[1]!] ?? words[1]!;
        for (let i = n + 1; kept.delete(i) && !doc.line(i).text.includes(close); i++);
      }
      for (const heredoc of heredocs(doc, doc.line(n))) {
        for (let i = heredoc.first; i <= heredoc.last; i++) kept[heredoc.dedented ? "delete" : "add"](i);
        n = heredoc.last;
      }
    }
  }
  return text
    .split("\n")
    .map((line, i) => (i === 0 ? "" : kept.has(first.number + i) ? VERBATIM_BREAK : "\n") + line)
    .join("");
}

export const CONFIGURE_TEMPLATES_KEY = "\u0000configure";
const EMMET_KEY = "\u0000emmet";

/** Wraps `from..to` with the abbreviation the user enters. */
async function surroundWithEmmet(view: EditorView, from: number, to: number, indent: string, syntax: EmmetSyntax) {
  const { doc } = view.state;
  const text = dedentSelection(reindentableText(view.state, from, to), indent).join("\n");
  // The prompt checks what is typed with the engine.
  await loadEmmet();
  const abbreviation = await promptAbbreviation({
    title: "Surround with Emmet",
    label: tx("Abbreviation, e.g."),
    example: "ul>li*",
    valid: (value) => wrapWithAbbreviation(value, text, syntax) !== null,
  });
  view.focus();
  const wrapped = abbreviation && wrapWithAbbreviation(abbreviation, text, syntax);
  if (!wrapped || view.state.doc !== doc || view.state.readOnly) return;
  view.dispatch({ selection: EditorSelection.range(from, to) });
  applySnippet(view, [{ from, to, snippet: `${wrapped}\${0}` }]);
}

/**
 * ⌥⌘T: wraps the selection (or, without one, `target` — the statement at the
 * caret — or the current line). As in IDEA the popup lists the language's
 * surrounders (mnemonics 1–9, 0, A–Z), then the `$SELECTION$` live templates, Emmet in markup
 * and "Configure Live Templates…".
 */
export function surroundWith(
  view: EditorView,
  target?: { from: number; to: number } | null,
  /** Surround with Live Template (⌥⌘J): only the `$SELECTION$` templates. */
  templatesOnly = false,
) {
  const state = view.state;
  const { language } = state.facet(templateDoc);
  let { from, to } = state.selection.main;
  const selected = from !== to;
  if (!selected && target && target.from <= from && from <= target.to) {
    ({ from, to } = target);
  } else if (!selected) {
    const line = state.doc.lineAt(from);
    from = line.from;
    to = line.to;
  }
  // Start at the first line's indentation, end before trailing blank lines.
  const first = state.doc.lineAt(from);
  const indent = /^[ \t]*/.exec(first.text)![0];
  if (from - first.from <= indent.length) from = first.from + indent.length;
  while (to > from && /\s/.test(state.sliceDoc(to - 1, to))) to--;
  let last = state.doc.lineAt(to);
  const lines = !selected || (from === first.from + indent.length && !state.sliceDoc(to, last.to).trim());
  if (lines && language === "ruby") {
    const heredoc = heredocs(state.doc, last).at(-1);
    if (heredoc) to = state.doc.line(heredoc.last).to;
    last = state.doc.lineAt(to);
  }
  if (lines && (language === "shellscript" || language === "powershell")) {
    const end = state.doc.line(commandEndLine(state, first.number, last.number));
    if (end.number > last.number) ({ to } = last = end);
  }
  const selection = state.sliceDoc(from, to);
  const inline = selected && first.number === last.number && !!selection.trim();
  const contexts = JSX_LANGUAGES.has(language) && isJsxRange(state, from, to) ? ["jsx"] : [];
  const templates = applicableTemplates(liveTemplates(), language, { contexts }).filter((t) => usesSelection(t.body));
  // Not `target`: the structure service has no JSON properties, so it is the whole document.
  const jsonRange = selected ? state.selection.main : state.doc.lineAt(state.selection.main.head);
  const json =
    !templatesOnly && isJsonLanguage(language)
      ? jsonSurroundTarget(state.doc.toString(), jsonRange.from, jsonRange.to, !selected)
      : null;
  const surrounders = templatesOnly
    ? []
    : json
      ? jsonSurrounders(json.kind)
      : surroundersFor(language, { lines, inline, indented: !!indent });
  const emmet =
    useEmmetSettings.getState().enabled && selection.trim() ? surroundSyntax(state, language, from, to) : null;
  const wrappers: LiveTemplate[] = emmet
    ? [
        ...templates,
        {
          id: EMMET_KEY,
          group: "",
          abbrev: "Emmet",
          description: tx("Surround with an Emmet abbreviation"),
          body: "",
          contexts: [],
        },
      ]
    : templates;
  const entries = surroundEntries(surrounders, wrappers);
  const byId = new Map<string, Surrounder | LiveTemplate>([...surrounders, ...wrappers].map((x) => [x.id, x]));
  const items: ChooserItem[] = [];
  for (const e of entries) {
    if (e.kind === "template" && !templatesOnly && !items.some((i) => i.section))
      items.push({ key: "\u0000templates", label: "Live templates", section: true });
    const x = byId.get(e.id)!;
    items.push(
      e.kind === "surrounder"
        ? { key: e.id, label: x.description, mnemonic: e.mnemonic ?? undefined }
        : {
            key: e.id,
            label: (x as LiveTemplate).abbrev,
            detail: x.description,
            mnemonic: e.mnemonic ?? undefined,
            mnemonicIndex: e.mnemonicIndex ?? undefined,
          },
    );
  }
  if (templates.length) {
    items.push({ key: "\u0000separator", label: "", section: true });
    items.push({ key: CONFIGURE_TEMPLATES_KEY, label: "Configure Live Templates…" });
  }
  showChooser({
    title: templatesOnly ? "Surround with Live Template" : "Surround With",
    anchor: caretAnchor(view),
    mnemonics: true,
    emptyText: templatesOnly ? "No live templates to surround with" : "Nothing to surround with here",
    items,
    onPick: (item) => {
      view.focus();
      if (item.key === CONFIGURE_TEMPLATES_KEY) {
        void executeAction("file.settings", "editor.liveTemplates");
        return;
      }
      const t = byId.get(item.key);
      if (!t || view.state.sliceDoc(from, to) !== selection) return;
      if (emmet && item.key === EMMET_KEY) {
        void surroundWithEmmet(view, from, to, indent, emmet);
        return;
      }
      if (json && surrounders.some((s) => s.id === t.id)) {
        if (view.state.doc !== state.doc) return;
        view.dispatch({ selection: EditorSelection.range(json.from, json.to) });
        void expandInto(view, t, json.from, json.to, {
          selection: surroundedText(t, state.sliceDoc(json.from, json.to)),
          selectionIndent: /^[ \t]*/.exec(state.doc.lineAt(json.from).text)![0],
        });
        return;
      }
      view.dispatch({ selection: EditorSelection.range(from, to) });
      void expandInto(view, t, from, to, {
        selection: reindentableText(view.state, from, to),
        selectionIndent: indent,
      });
    },
    onCancel: () => view.focus(),
  });
}

/**
 * Save as Live Template…: adds a User template whose text is the selection, in
 * the file's language, and opens it in Settings › Live Templates (IDEA's
 * SaveAsTemplate).
 */
export function saveAsLiveTemplate(view: EditorView) {
  const { state } = view;
  // The primary selection, or the first non-empty one when the primary caret has none.
  const range = state.selection.main.empty ? state.selection.ranges.find((r) => !r.empty) : state.selection.main;
  if (!range || !state.sliceDoc(range.from, range.to).trim()) return;
  const { from, to } = range;
  const indent = /^[ \t]*/.exec(state.doc.lineAt(from).text)![0];
  const t: LiveTemplate = {
    id: newTemplateId(),
    group: "User",
    abbrev: "abbr",
    description: "",
    body: bodyFromText(state.sliceDoc(from, to), indent),
    contexts: [state.facet(templateDoc).language],
  };
  saveTemplate(t);
  void executeAction("file.settings", `editor.liveTemplates#${t.id}`);
}

// ---------------------------------------------------------------------------
// Postfix

export function applyPostfix(view: EditorView, t: PostfixTemplate, target: PostfixTarget) {
  if (view.state.selection.ranges.length > 1) return;
  const ctx = getContext();
  const diffPane = !!(ctx.diffEditorFocus || ctx.embeddedEditorFocus) && focusedDiffPane(false) === view;
  const withAction = !!t.action && !!getAction(t.action) && !diffPane;
  const candidates = candidatesFor(t, target, withAction);
  const run = (c: PostfixTarget["candidates"][number]) => {
    // The snippet indents every line after the first, but not to the level `$EXPR$` has in the body.
    const indent = /^[ \t]*/.exec(view.state.doc.lineAt(c.from).text)![0];
    const source = reindentableText(view.state, c.from, c.from + c.text.length);
    const text = source.replaceAll(`\n${indent}`, `\n${/^([ \t]*).*\$EXPR\$/m.exec(t.body)?.[1] ?? ""}`);
    const expr = needsParentheses(t, c.text, view.state.facet(templateDoc).language) ? `(${text})` : text;
    // The key may have grown since the target was computed (completion).
    const end = Math.max(target.end, view.state.selection.main.head);
    if (withAction) {
      // The outermost candidate starts its line: the whole `expr.key` is a statement to end.
      const statement = !!t.statement && target.candidates.some((x) => x.statement);
      const doc = view.state.doc;
      void (async () => {
        // Inside an expression the declaration goes before the statement; not where that changes when it runs.
        const why =
          t.statement && !c.statement
            ? await hoistRefusal(view, c.from, target.dot).catch(() => "the code could not be analyzed")
            : null;
        // The action runs in the active editor: not if focus moved to another one meanwhile.
        if (view.state.doc !== doc || (activeEditor() ?? { view }).view !== view) return;
        if (why) return showHint(view, `Cannot perform refactoring: ${why}`);
        const ran = await runPostfixAction(view, t.action!, c.from, target.dot, end, statement);
        // A statement template's body can't go inside an expression.
        if (!ran && (c.statement || !t.statement))
          await expandInto(view, t, c.from, target.dot, { predefined: { EXPR: expr }, expression: c.text });
      })();
      return;
    }
    const values = t.values?.(text, { state: view.state, pos: c.from });
    void expandInto(view, t, c.from, end, { predefined: { EXPR: expr, ...values }, expression: c.text });
  };
  if (candidates.length <= 1) {
    if (candidates[0]) run(candidates[0]);
    return;
  }
  showChooser({
    title: "Expressions",
    anchor: caretAnchor(view),
    items: candidates.map((c, i) => ({ key: String(i), label: c.text.replace(/\s+/g, " ") })),
    onPick: (item) => {
      view.focus();
      run(candidates[Number(item.key)]!);
    },
    onCancel: () => view.focus(),
  });
}

/**
 * Removes the `.key`, selects the expression and runs `action` on it. A statement is
 * ended with `;` first, so the language server sees complete code. False when the
 * action is unavailable here (the expression stays selected for the template).
 */
async function runPostfixAction(
  view: EditorView,
  action: string,
  from: number,
  dot: number,
  end: number,
  statement: boolean,
): Promise<boolean> {
  const after = view.state.doc.sliceString(end, Math.min(view.state.doc.length, end + 80));
  const insert = statement && !/^[ \t]*;/.test(after) ? ";" : "";
  view.dispatch({ changes: { from: dot, to: end, insert }, selection: EditorSelection.range(from, dot) });
  markPostfixIntroduce(view);
  // Part of the expansion: a recorded macro has the key that expanded it and must not run this again.
  if (await executeActionQuietly(action)) return true;
  // The action didn't run (unavailable / cancelled): don't leak the marker into a later introduce.
  consumePostfixIntroduce(view);
  if (insert)
    view.dispatch({ changes: { from: dot, to: dot + insert.length }, selection: EditorSelection.range(from, dot) });
  return false;
}

function postfixAt(state: EditorState, pos: number): { target: PostfixTarget; templates: PostfixTemplate[] } | null {
  const settings = usePostfixSettings.getState();
  if (!settings.enabled || state.selection.ranges.length > 1) return null;
  const { language } = state.facet(templateDoc);
  const templates = postfixTemplatesFor(language, new Set(settings.disabled), settings.custom, settings.overrides);
  if (!templates.length || inCommentOrString(state, pos)) return null;
  const target = findPostfixTarget(state, pos, language);
  if (!target) return null;
  return {
    target,
    templates: templates.filter((t) => candidatesFor(t, target, !!t.action && !!getAction(t.action)).length > 0),
  };
}

export function expandPostfixAtCaret(view: EditorView): boolean {
  const sel = view.state.selection.main;
  if (!sel.empty || !usePostfixSettings.getState().expandWithTab) return false;
  // `obj.var|iant`: the caret is inside a longer name, not after a template key.
  const line = view.state.doc.lineAt(sel.head);
  if (/[\p{L}\p{N}_$]/u.test(charAround(line.text, sel.head - line.from))) return false;
  const found = postfixAt(view.state, sel.head);
  if (!found || !found.target.key) return false;
  const t = found.templates.find((x) => x.key === found.target.key);
  if (!t) return false;
  applyPostfix(view, t, found.target);
  return true;
}

// ---------------------------------------------------------------------------
// Completion

/** Keys that can't name a member where they are keywords, so what is typed after the dot means the template. */
const STATEMENT_KEYS = new Set(["else", "for", "if", "return", "switch", "try", "while"]);

export const templateCompletionSource: CompletionSource = (ctx: CompletionContext): CompletionResult | null => {
  const { state, pos } = ctx;
  if (state.field(templateLookup, false)) return templateLookupSource(ctx) as CompletionResult | null;
  const word = wordBefore(state, pos);
  const afterDot = word ? state.sliceDoc(word.from - 1, word.from) === "." : state.sliceDoc(pos - 1, pos) === ".";
  if (afterDot) {
    if (!usePostfixSettings.getState().showInCompletion) return null;
    // PHP's dot joins strings: Enter after it is a new line, not the first template.
    if (!word && !ctx.explicit && state.facet(templateDoc).language === "php") return null;
    const found = postfixAt(state, pos);
    if (!found || !found.templates.length) return null;
    const { target } = found;
    const typed = state.sliceDoc(target.dot + 1, pos);
    const options: Completion[] = found.templates.map((t) => ({
      label: t.key,
      detail: t.description,
      type: "snippet",
      // `cond.if` is the template: above the members that only contain the letters.
      ...(t.key === typed && STATEMENT_KEYS.has(typed)
        ? { preferExact: true }
        : { boost: -10, section: { name: "Postfix", rank: 99 } }),
      apply: (view: EditorView) => {
        const now = findPostfixTarget(
          view.state,
          view.state.selection.main.head,
          view.state.facet(templateDoc).language,
        );
        applyPostfix(view, t, now ? { ...now, end: view.state.selection.main.head } : target);
      },
    }));
    const validFor = (text: string) =>
      text === typed || (/^\w*$/.test(text) && !STATEMENT_KEYS.has(typed) && !STATEMENT_KEYS.has(text));
    return { from: target.dot + 1, options, validFor };
  }
  if (!word || !useLiveTemplateOptions.getState().showInCompletion) return null;
  return liveTemplateOptions(state, pos, word);
};

// ---------------------------------------------------------------------------
// Extension

/** Expands Emmet only when it is enabled and `key` is the chosen expansion key. */
function expandEmmetOnKey(view: EditorView, language: string, key: EmmetExpandKey): boolean {
  if (view.state.readOnly || useEmmetSettings.getState().expandKey !== key) return false;
  return expandEmmetAtCaret(view, language);
}

export function templateEditorExtension(ctx: EditorDocContext): Extension {
  const assembly = ctx.language === "jsonc" && /\.(asmdef|asmref)$/i.exec(ctx.path)?.[1]?.toLowerCase();
  if (hasEmmet(ctx.language) && useEmmetSettings.getState().enabled) void loadEmmet().catch(() => {});
  if (isTauri()) void loadUserName();
  const contextProvider: ContextProvider = (state, pos, inComment) => [
    ...(state.facet(templateDoc).language === "python" ? pythonTemplateContexts(state, pos, inComment) : []),
    ...(assembly && useProject.getState().project?.unity ? [`unity-${assembly}`] : []),
  ];
  return [
    templateDoc.of({ path: ctx.path, language: ctx.language }),
    fieldCompletion,
    templateSnippet,
    completeOnFieldMove,
    templateFieldKeys,
    templateLookup,
    endTemplateLookup,
    EditorState.languageData.of(() => [
      {
        [TEMPLATE_CONTEXT_KEY]: contextProvider,
        [EXTRA_COMPLETION_KEY]: templateCompletionSource,
        [EXCLUSIVE_COMPLETION_KEY]: (state: EditorState) =>
          state.field(templateLookup, false) ? templateLookupSource : null,
      },
    ]),
    Prec.high(
      keymap.of([
        { key: "Enter", run: unlessLookup(nextLiveSnippetField) },
        {
          key: "Enter",
          run: (view) => {
            if (completionStatus(view.state) === "active" || snippetActive(view.state)) return false;
            return expandEmmetOnKey(view, ctx.language, "Enter");
          },
        },
        {
          key: "Tab",
          run: (view) => {
            if (view.state.readOnly || completionStatus(view.state) === "active") return false;
            if (expandPostfixAtCaret(view)) return true;
            if (useLiveTemplateOptions.getState().expandWithTab && expandLiveTemplateAtCaret(view)) return true;
            return expandEmmetOnKey(view, ctx.language, "Tab");
          },
        },
      ]),
    ),
  ];
}
