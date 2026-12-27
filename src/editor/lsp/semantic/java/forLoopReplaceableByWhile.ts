/**
 * IDEA's `ForLoopReplaceableByWhile` inspection and quick fix.
 *
 * A `for` loop with no initializer and no update whose condition is not `true`, such as
 * `for (; it.hasNext(); )`, is reported on its `for` keyword as "for loop statement may be replace
 * by 'while' loop" (JetBrains' wording, grammar included), and "Replace with 'while'" rewrites it
 * as a braced `while` loop. With `m_ignoreLoopsWithoutConditions` on (the default), loops without
 * a condition (`for (;;)`) and loops whose condition is `true` (`for (; true; )`) are left alone;
 * with the option off they are reported too.
 *
 * Limitation: JetBrains also registers loops with an initializer or update, and infinite loops
 * when the option is on, at INFORMATION level on the fly, with an action that moves the
 * initializer before the loop and the update into the body. This implementation reports and
 * fixes only the warning-level loops above.
 *
 * The check reads only the `@lezer/java` syntax tree. Comments are nodes in that tree: they are
 * skipped when locating the header parts and the body, and any comment in a gap between the
 * header tokens or between `for` and `(` (which the rewrite would drop) keeps the quick fix from
 * being offered. Comments inside the condition, between `)` and a braced body, or before an
 * unbraced body are kept.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION,
  JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_PRODUCER,
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "java.replaceForWithWhile";
const INSPECT_DELAY = 300;
const OPTION_IGNORE_INFINITE = "m_ignoreLoopsWithoutConditions";
const SOURCE = "Java";

type Source = (from: number, to: number) => string;

export interface ForLoopRewrite {
  from: number;
  to: number;
  insert: string;
}

export interface ForLoopToWhile {
  /** The whole `for` statement. */
  from: number;
  to: number;
  /** The `for` keyword, which the inspection reports. */
  keyword: { from: number; to: number };
  /** The condition of the `while` loop (`true` when the `for` has none). */
  condition: string;
  /** The edit that turns the loop into a `while` loop, or null when a comment in the header blocks it. */
  rewrite: ForLoopRewrite | null;
}

interface ForHeader {
  open: SyntaxNode;
  firstSemi: SyntaxNode;
  condition: SyntaxNode | null;
  secondSemi: SyntaxNode;
  close: SyntaxNode;
}

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION);

const ignoreInfiniteLoops = () =>
  inspectionOption(inspectionProfile(), JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION, OPTION_IGNORE_INFINITE);

const isComment = (name: string) => name === "LineComment" || name === "BlockComment";

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** Whether `node` is `true`, possibly parenthesized. */
function isTrueLiteral(node: SyntaxNode, source: Source): boolean {
  let current = node;
  for (;;) {
    if (current.name === "BooleanLiteral") return source(current.from, current.to) === "true";
    if (current.name !== "ParenthesizedExpression") return false;
    const children = directChildren(current);
    if (children.length !== 3 || children[0]!.name !== "(" || children[2]!.name !== ")") return false;
    current = children[1]!;
  }
}

/**
 * The parts of a classic `for (; condition; )` header, or null when the loop is enhanced or has an
 * initializer or an update. `@lezer/java` puts the semicolon inside a `LocalVariableDeclaration`,
 * so a declared initializer leaves only one direct `;` child; an expression initializer or an
 * update puts children before the first or after the second direct `;`.
 */
function headerOf(spec: SyntaxNode): ForHeader | null {
  // Comments are nodes too; a comment in any gap is caught by `rewriteOf`.
  const parts = directChildren(spec).filter((part) => !isComment(part.name));
  if (parts.length < 4) return null;
  const open = parts[0]!;
  const close = parts.at(-1)!;
  if (open.name !== "(" || close.name !== ")") return null;
  const semis: number[] = [];
  for (let i = 1; i < parts.length - 1; i++) if (parts[i]!.name === ";") semis.push(i);
  if (semis.length !== 2) return null;
  const [first, second] = semis as [number, number];
  if (first !== 1 || second !== parts.length - 2) return null;
  if (second > first + 2) return null;
  const condition = second === first + 2 ? parts[first + 1]! : null;
  return { open, firstSemi: parts[first]!, condition, secondSemi: parts[second]!, close };
}

const indentAt = (state: EditorState, pos: number) => /^\s*/.exec(state.doc.lineAt(pos).text)![0];

/**
 * The edit that rewrites the loop as a `while` loop. A block body keeps its braces and text; a
 * non-block body is put in braces, reindented (text blocks keep their lines as written); an empty
 * body becomes `{}`. A header comment, or a comment on its own line between `)` and a non-block
 * body, would be lost, so no rewrite is returned then.
 */
function rewriteOf(
  state: EditorState,
  node: SyntaxNode,
  keyword: SyntaxNode,
  spec: SyntaxNode,
  body: SyntaxNode,
  header: ForHeader,
  condition: string,
  source: Source,
): ForLoopRewrite | null {
  const gaps = [
    source(keyword.to, header.open.from),
    source(header.open.to, header.firstSemi.from),
    header.condition
      ? source(header.firstSemi.to, header.condition.from)
      : source(header.firstSemi.to, header.secondSemi.from),
    header.condition ? source(header.condition.to, header.secondSemi.from) : "",
    source(header.secondSemi.to, header.close.from),
  ];
  if (gaps.some((gap) => /\S/.test(gap))) return null;
  const head = `while (${condition})`;
  const gap = source(spec.to, body.from);
  // A block body starts after the gap, which stays untouched (including any comment in it).
  if (body.name === "Block") return { from: node.from, to: spec.to, insert: head };

  const commented = /\S/.test(gap);
  const gapBreak = /[\r\n]/.test(gap);
  if (commented && gapBreak) return null;

  if (body.name === ";") {
    const comment = commented ? gap.trim() : "";
    return {
      from: node.from,
      to: node.to,
      insert: comment ? `${head} { ${comment} }` : `${head} {}`,
    };
  }

  const bodyText = source(body.from, body.to);
  if (!gapBreak && !/[\r\n]/.test(bodyText)) {
    const comment = commented ? `${gap.trim()} ` : "";
    return { from: node.from, to: node.to, insert: `${head} { ${comment}${bodyText} }` };
  }

  const outer = indentAt(state, node.from);
  const inner = outer + state.facet(indentUnit);
  const bodyOuter = indentAt(state, body.from);
  const leading = commented ? ` ${gap.trim()}` : "";
  const lineBreak = state.lineBreak;
  const textBlocks: Array<{ from: number; to: number }> = [];
  if (bodyText.includes('"""')) {
    body.cursor().iterate(({ name, from, to }) => {
      if (name === "TextBlock") textBlocks.push({ from, to });
    });
  }
  const insideTextBlock = (from: number) => textBlocks.some((block) => from > block.from && from <= block.to);
  const lines: string[] = [];
  let pos = body.from;
  while (pos <= body.to) {
    const line = state.doc.lineAt(pos);
    const content = state.sliceDoc(Math.max(pos, line.from), Math.min(body.to, line.to));
    if (pos === body.from) lines.push(inner + content);
    else if (!content.trim()) lines.push("");
    else if (insideTextBlock(line.from)) lines.push(content);
    else if (content.startsWith(bodyOuter)) lines.push(inner + content.slice(bodyOuter.length));
    else lines.push(inner + content.trimStart());
    if (line.to >= body.to) break;
    pos = line.to + 1;
  }
  return {
    from: node.from,
    to: node.to,
    insert: `${head} {${leading}${lineBreak}${lines.join(lineBreak)}${lineBreak}${outer}}`,
  };
}

/** The `for` loop at `node` when the inspection reports it, with its rewrite when one is safe. */
function loopOf(state: EditorState, node: SyntaxNode, source: Source, ignoreInfinite: boolean): ForLoopToWhile | null {
  if (hasError(node)) return null;
  const keyword = node.firstChild;
  if (!keyword || keyword.name !== "for") return null;
  let spec = keyword.nextSibling;
  while (spec && isComment(spec.name)) spec = spec.nextSibling;
  if (!spec || spec.name !== "ForSpec") return null;
  let body = spec.nextSibling;
  while (body && isComment(body.name)) body = body.nextSibling;
  if (!body || body.nextSibling || body.from >= body.to) return null;
  const header = headerOf(spec);
  if (!header) return null;
  const conditionNode = header.condition;
  if (ignoreInfinite && (conditionNode === null || isTrueLiteral(conditionNode, source))) return null;
  const condition = conditionNode ? source(conditionNode.from, conditionNode.to) : "true";
  return {
    from: node.from,
    to: node.to,
    keyword: { from: keyword.from, to: keyword.to },
    condition,
    rewrite: rewriteOf(state, node, keyword, spec, body, header, condition, source),
  };
}

/** Every reported `for` loop in `state`, in document order. */
export function forLoopsReplaceableByWhile(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  ignoreInfinite = ignoreInfiniteLoops(),
): ForLoopToWhile[] {
  const out: ForLoopToWhile[] = [];
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const docLength = state.doc.length;
  tree.iterate({
    enter(ref) {
      if (ref.name !== "ForStatement") return;
      // The rest of a long file may not be parsed yet.
      if (ref.to >= tree.length && tree.length < docLength) return;
      const found = loopOf(state, ref.node, source, ignoreInfinite);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The innermost reported, rewritable `for` loop containing `pos`. */
export function forLoopReplaceableByWhileAt(state: EditorState, pos: number): ForLoopToWhile | null {
  const tree = syntaxTree(state);
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const seen = new Set<string>();
  const candidates: SyntaxNode[] = [];
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "ForStatement" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (node.to >= tree.length && tree.length < state.doc.length) continue;
      candidates.push(node);
    }
  }
  candidates.sort((a, b) => a.to - a.from - (b.to - b.from));
  for (const node of candidates) {
    const found = loopOf(state, node, source, ignoreInfiniteLoops());
    if (found?.rewrite) return found;
  }
  return null;
}

function label(): string {
  return tx("Replace with 'while'");
}

function actionOf(view: EditorView, found: ForLoopToWhile, doc: Text, quickFix: boolean): ContributedIntention {
  const rewrite = found.rewrite!;
  return {
    id: INTENTION_ID,
    label: label(),
    icon: "bulb",
    ...(quickFix ? { quickFix: true, emphasis: true } : {}),
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      view.dispatch({
        changes: { from: rewrite.from, to: rewrite.to, insert: rewrite.insert },
        userEvent: "input",
        scrollIntoView: true,
      });
    },
  };
}

/** The action at the caret: replace the reported `for` loop with a `while` loop. */
export function forLoopReplaceableByWhileIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = forLoopReplaceableByWhileAt(state, state.selection.main.head);
  if (!found?.rewrite) return [];
  return [actionOf(view, found, state.doc, false)];
}

/** The fix for each reported `for` loop of the diagnostic range `from..to`. */
export function forLoopReplaceableByWhileFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return forLoopsReplaceableByWhile(state)
    .filter((found) => found.rewrite && found.keyword.from <= to && found.keyword.to >= from)
    .map((found) => actionOf(view, found, doc, true));
}

function diagnosticOf(text: Text, found: ForLoopToWhile): Diagnostic {
  return {
    range: offsetsToRange(text, found.keyword.from, found.keyword.to),
    severity: "warning",
    message: tx("for loop statement may be replace by 'while' loop"),
    source: SOURCE,
    code: JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION,
  };
}

class ForLoopReplaceableByWhilePlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const state = this.view.state;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(forLoopsReplaceableByWhile(state, tree).map((found) => diagnosticOf(state.doc, found)));
  }
}

/** Reports `for (; cond; )` as "for loop statement may be replace by 'while' loop". */
export function forLoopReplaceableByWhileExtension(): Extension {
  return ViewPlugin.fromClass(ForLoopReplaceableByWhilePlugin);
}
