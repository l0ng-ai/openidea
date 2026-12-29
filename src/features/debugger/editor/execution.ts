/**
 * Execution point in the editor: the suspended line (background only, as in
 * IDEA) and inline values of the frame's locals after line ends.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutterLineClass,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import type { Variable } from "@/platform/ipc";
import { executionLine } from "../inlineWatches";
import { activeSession, rootOf, useDebug, useExecutionPoint } from "../state";
import { isJvmDebugAdapter, markForValue, useObjectMarks } from "../objectMarks";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { tx } from "@/platform/i18n";
import { identifierOccurrences, identifiersIn, inlineValue, shownValue } from "../values";
import { formatStringVariables } from "./rustFormat";
import { showQuickValue } from "./valueTooltip";
import styles from "./editor.module.css";

/** How far above the execution point inline values are shown. */
const INLINE_SPAN = 60;
const MAX_PER_LINE = 4;

// Lezer's frame boundaries across the structured parsers.
const FRAME_SCOPES = new Set([
  "FunctionDeclaration",
  "FunctionDefinition",
  "FunctionExpression",
  "FunctionDecl",
  "FunctionItem",
  "FunctionLiteral",
  "MethodDeclaration",
  "MethodDefinition",
  "MethodDecl",
  "ConstructorDeclaration",
  "LambdaExpression",
  "ArrowFunction",
  "ClosureExpression",
  "StaticInitializer",
  "StaticBlock",
  "ClassDefinition",
  "ClassDeclaration",
  "ClassExpression",
]);
const MODULE_SCOPES = new Set(["Program", "Script", "SourceFile"]);
/** Where a quote is not the start of a literal: `don't`, `/'/`, `'static`, `'outer:`, `1'000`. */
const PLAIN_QUOTE = /comment|regexp|^(Lifetime|LoopLabel|JSXText|Number)$/i;
const NOT_CODE = new RegExp(`string|${PLAIN_QUOTE.source}`, "i");
/** Inside a string these are embedded code: `${name}`, an f-string's `{name}`. */
const VARIABLE = /^variable(Name)?$/i;

function frameAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (FRAME_SCOPES.has(node.name)) return node;
  }
  return null;
}

function inFrame(tree: Tree, pos: number, frame: SyntaxNode | null, captured = false): boolean {
  let node: SyntaxNode | null = tree.resolveInner(pos, 1);
  const variable = captured || VARIABLE.test(node.name);
  for (; node; node = node.parent) {
    if (!variable && NOT_CODE.test(node.name)) return false;
    if (FRAME_SCOPES.has(node.name))
      return frame !== null && node.from === frame.from && node.to === frame.to && node.name === frame.name;
  }
  return frame === null;
}

function opensLiteral(tree: Tree, pos: number): boolean {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (PLAIN_QUOTE.test(node.name)) return false;
  }
  return true;
}

/**
 * Whether the tokenizer calls a name a variable though it is not one: a member, a C# format or a shell default.
 * `before` is the text up to the name from the last delimiter of embedded code (`${`).
 */
function notVariable(before: string, language: string): boolean {
  if (/(?:^|[^.])\.$|::$/.test(before)) return true; // `${user.name}`, `${user::name}`
  if (language === "csharp") {
    // `{total:c}`; the colon of a conditional or a named argument is in brackets.
    const brackets = /\([^()[\]]*\)|\[[^()[\]]*\]/g;
    let hole = before;
    while (brackets.test(hole)) hole = hole.replace(brackets, "");
    return /^\}*\{+[^([{]*:/.test(hole);
  }
  if (language === "shellscript") return !/\$\{?[#!]?$|\$\(\(/.test(before); // `${dir:-name}`
  return false;
}

interface Occurrence {
  name: string;
  offset: number;
  /** Named by a Rust format string, which the parser reads as plain text. */
  captured?: boolean;
}

/** Variables the parser sees in a line, including those embedded in its string literals. */
function parsedVariables(text: string, from: number, tree: Tree, language: string, doc: Text): Occurrence[] {
  const found: Occurrence[] = [];
  let embedded = 0;
  tree.iterate({
    from,
    to: from + text.length,
    enter: (node) => {
      const offset = node.from - from;
      if (language === "rust") {
        for (const variable of formatStringVariables(node.node, doc)) {
          const at = variable.from - from;
          if (at >= 0 && at < text.length) found.push({ name: variable.name, offset: at, captured: true });
        }
      }
      if (node.name === "templateDelimiter") embedded = offset;
      else if (VARIABLE.test(node.name) && !notVariable(text.slice(embedded, offset), language))
        found.push({ name: text.slice(offset, node.to - from), offset });
    },
  });
  return found;
}

function frameIdentifiers(
  text: string,
  from: number,
  tree: Tree | null,
  frame: SyntaxNode | null,
  values: Record<string, string>,
  language: string,
  doc: Text,
): string[] {
  const names = new Set<string>();
  const quotes = tree ? (offset: number) => opensLiteral(tree, from + offset) : undefined;
  const occurrences: Occurrence[] = identifierOccurrences(text, quotes);
  if (tree) occurrences.push(...parsedVariables(text, from, tree, language, doc));
  for (const { name, offset, captured } of occurrences.sort((a, b) => a.offset - b.offset)) {
    if (!Object.hasOwn(values, name) || names.has(name)) continue;
    if (!tree || inFrame(tree, from + offset, frame, captured)) names.add(name);
  }
  return [...names];
}

interface InlinePart {
  name: string;
  text: string;
  /** Leading text before the object mark badge, when marked. */
  beforeMark?: string;
  /** Session-scoped object label, when marked. */
  mark?: string | null;
  /** Trailing text after the object mark badge, when marked. */
  afterMark?: string;
  variable: Variable;
  truncated: boolean;
}

class InlineValues extends WidgetType {
  constructor(readonly parts: InlinePart[]) {
    super();
  }
  eq(o: InlineValues) {
    return (
      o.parts.length === this.parts.length &&
      o.parts.every(
        (part, i) =>
          part.name === this.parts[i]?.name && part.text === this.parts[i]?.text && part.mark === this.parts[i]?.mark,
      )
    );
  }
  toDOM(view: EditorView) {
    const span = document.createElement("span");
    span.className = styles.inlineValue!;
    for (const [index, part] of this.parts.entries()) {
      if (index > 0) span.append(document.createTextNode(", "));
      const piece = document.createElement("span");
      piece.className = styles.inlineValuePart!;
      if (part.mark) {
        if (part.beforeMark) piece.append(document.createTextNode(part.beforeMark));
        const badge = document.createElement("span");
        badge.className = styles.inlineMark!;
        badge.textContent = `[${part.mark}]`;
        piece.append(badge);
        if (part.afterMark) piece.append(document.createTextNode(part.afterMark));
      } else {
        piece.textContent = part.text;
      }
      piece.title = part.mark
        ? `${part.name} = ${part.variable.value} [${part.mark}]`
        : `${part.name} = ${part.variable.value}`;
      piece.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const session = activeSession();
        if (!session || session.status !== "paused") return;
        const pos = view.posAtDOM(piece);
        showQuickValue(view, pos, part.name, part.variable, session.id, null);
      });
      span.append(piece);
      if (part.truncated) {
        const show = document.createElement("button");
        show.type = "button";
        show.className = styles.inlineShow!;
        show.textContent = `…${tx("Show")}`;
        show.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const session = activeSession();
          if (!session || session.status !== "paused") return;
          const pos = view.posAtDOM(show);
          showQuickValue(view, pos, part.name, part.variable, session.id, null);
        });
        span.append(show);
      }
    }
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

interface Exec {
  line: number;
  top: boolean;
}

const setExec = StateEffect.define<Exec | null>();
/** Forces a rebuild of the inline values, which otherwise only follow document and debug-state changes. */
const refreshInline = StateEffect.define<null>();

function currentExec(path: string): Exec | null {
  const p = useExecutionPoint.getState();
  return p.path === path ? { line: p.line, top: p.top } : null;
}

/** `name: value` pairs for identifiers on `text` that are known locals. */
export function inlineValuesFor(
  text: string,
  values: Record<string, string | Variable>,
  variables?: Record<string, Variable>,
  marks?: Readonly<Record<string, string>>,
  jvmSession = false,
): InlinePart[] | null {
  return inlinePartsFor(identifiersIn(text), values, variables, marks, jvmSession);
}

function inlinePartsFor(
  identifiers: readonly string[],
  values: Record<string, string | Variable>,
  variables?: Record<string, Variable>,
  marks?: Readonly<Record<string, string>>,
  jvmSession = false,
): InlinePart[] | null {
  const parts: InlinePart[] = [];
  for (const id of identifiers) {
    if (!Object.hasOwn(values, id)) continue;
    const raw = values[id];
    if (raw === undefined) continue;
    const variable =
      typeof raw === "string"
        ? (variables?.[id] ?? {
            name: id,
            value: raw,
            typeName: null,
            variablesReference: 0,
            evaluateName: id,
          })
        : raw;
    const shown = shownValue(variable.value, variable.typeName);
    const mark = markForValue(marks, variable.value, variable.typeName, jvmSession);
    if (mark) {
      const beforeMark = shown.label ? `${id}: ${shown.label} ` : `${id}: `;
      const summary = shown.text ? inlineValue(shown.text, 40) : "";
      const afterMark = summary ? ` ${summary}` : "";
      parts.push({
        name: id,
        text: `${beforeMark}[${mark}]${afterMark}`,
        beforeMark,
        mark,
        afterMark,
        variable,
        truncated: shown.text.length > 40,
      });
    } else {
      const value = shown.text || shown.label || variable.value;
      parts.push({
        name: id,
        text: `${id}: ${inlineValue(value, 40)}`,
        variable,
        truncated: value.length > 40,
      });
    }
    if (parts.length >= MAX_PER_LINE) break;
  }
  return parts.length ? parts : null;
}

function lineDecorations(state: EditorState, exec: Exec | null): DecorationSet {
  if (!exec || exec.line >= state.doc.lines) return Decoration.none;
  const line = state.doc.line(exec.line + 1);
  return Decoration.set([Decoration.line({ class: `${styles.execLine} cm-openidea-lineBg` }).range(line.from)]);
}

/** The yellow arrow CLion, RustRover and Rider draw in the gutter at the execution point. */
class ExecArrow extends GutterMarker {
  elementClass = styles.execArrow!;
}
const EXEC_ARROW = new ExecArrow();
const ARROW_LANGUAGES = new Set(["c", "cpp", "objective-c", "objective-cpp", "rust", "csharp", "fsharp", "vb"]);

function arrowMarkers(state: EditorState, exec: Exec | null): RangeSet<GutterMarker> {
  if (!exec || exec.line >= state.doc.lines) return RangeSet.empty;
  return RangeSet.of([EXEC_ARROW.range(state.doc.line(exec.line + 1).from)]);
}

export function executionPoint(ctx: EditorDocContext): Extension {
  const path = ctx.path;
  const arrow = ARROW_LANGUAGES.has(ctx.language ?? "");
  const execField = StateField.define<Exec | null>({
    create: () => currentExec(path),
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setExec)) return e.value;
      if (value && tr.docChanged) {
        const doc = tr.startState.doc;
        if (value.line >= doc.lines) return value;
        const pos = tr.changes.mapPos(doc.line(value.line + 1).from, 1);
        return { ...value, line: tr.state.doc.lineAt(pos).number - 1 };
      }
      return value;
    },
    provide: (f) => [
      executionLine.computeN([f], (state) => {
        const exec = state.field(f);
        return exec ? [exec.line] : [];
      }),
      EditorView.decorations.compute([f], (state) => lineDecorations(state, state.field(f))),
      arrow ? gutterLineClass.compute([f], (state) => arrowMarkers(state, state.field(f))) : [],
    ],
  });

  // Keep the execution line alive even if an inline-value renderer fails.
  const sync = ViewPlugin.fromClass(
    class {
      private unsub: () => void;
      private pending = false;
      private destroyed = false;
      constructor(readonly view: EditorView) {
        this.unsub = useExecutionPoint.subscribe(() => this.refresh());
        // Hidden tabs retain EditorState while their views are unmounted.
        this.refresh();
      }
      refresh() {
        if (this.pending) return;
        this.pending = true;
        queueMicrotask(() => {
          this.pending = false;
          if (this.destroyed) return;
          const next = currentExec(path);
          const cur = this.view.state.field(execField);
          const moved = cur?.line !== next?.line || cur?.top !== next?.top || !!cur !== !!next;
          // Locals can change without moving the execution point.
          this.view.dispatch({
            effects: moved ? [setExec.of(next), refreshInline.of(null)] : refreshInline.of(null),
          });
        });
      }
      destroy() {
        this.destroyed = true;
        this.unsub();
      }
    },
  );

  const inline = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      private destroyed = false;
      private unsubSettings: () => void;
      private unsubMarks: () => void;
      constructor(readonly view: EditorView) {
        this.decorations = this.build();
        this.unsubSettings = onWorkflowSettingsChange(
          (s) => s.debugger.inlineValues,
          () => queueMicrotask(() => !this.destroyed && this.view.dispatch({ effects: refreshInline.of(null) })),
        );
        this.unsubMarks = useObjectMarks.subscribe(() =>
          queueMicrotask(() => !this.destroyed && this.view.dispatch({ effects: refreshInline.of(null) })),
        );
      }

      update(u: ViewUpdate) {
        const changedExec = u.startState.field(execField) !== u.state.field(execField);
        const refreshed = u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshInline)));
        if (
          u.docChanged ||
          u.viewportChanged ||
          changedExec ||
          syntaxTree(u.startState) !== syntaxTree(u.state) ||
          refreshed
        )
          this.decorations = this.build();
      }

      build(): DecorationSet {
        const exec = this.view.state.field(execField);
        if (!workflowSettings().debugger.inlineValues) return Decoration.none;
        const { sessionId, values, variables } = useExecutionPoint.getState();
        if (!exec || !Object.keys(values).length) return Decoration.none;
        const sid = sessionId ?? activeSession()?.id ?? null;
        const marks = sid != null ? useObjectMarks.getState().bySession[sid] : undefined;
        const sessionObj = sid != null ? useDebug.getState().sessions[sid] : undefined;
        const jvmSession = !!sessionObj && isJvmDebugAdapter(rootOf(sessionObj).adapter);
        const state = this.view.state;
        const doc = state.doc;
        if (exec.line < 0 || exec.line >= doc.lines) return Decoration.none;
        const suspended = doc.line(exec.line + 1);
        const tree = syntaxTreeAvailable(state, suspended.to) ? syntaxTree(state) : null;
        const at = suspended.from + Math.max(0, suspended.text.search(/\S/));
        const frame = tree ? frameAt(tree, at) : null;
        // A flat/unfinished parser cannot establish the frame boundary; don't guess at earlier lines.
        const scopeStart = frame
          ? doc.lineAt(frame.from).number - 1
          : tree && MODULE_SCOPES.has(tree.topNode.name)
            ? 0
            : exec.line;
        const first = Math.max(scopeStart, exec.line - INLINE_SPAN);
        const widgets = [];
        for (const { from, to } of this.view.visibleRanges) {
          const startLine = Math.max(doc.lineAt(from).number - 1, first);
          const endLine = Math.min(doc.lineAt(to).number - 1, exec.line);
          for (let l = startLine; l <= endLine; l++) {
            const line = doc.line(l + 1);
            const parts = inlinePartsFor(
              frameIdentifiers(line.text, line.from, tree, frame, values, ctx.language, doc),
              values,
              variables,
              marks,
              jvmSession,
            );
            if (parts) widgets.push(Decoration.widget({ widget: new InlineValues(parts), side: 1 }).range(line.to));
          }
        }
        return Decoration.set(widgets, true);
      }

      destroy() {
        this.destroyed = true;
        this.unsubSettings();
        this.unsubMarks();
      }
    },
    { decorations: (v) => v.decorations },
  );

  return [execField, sync, inline];
}
