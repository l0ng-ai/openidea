/**
 * IntelliJ's UnnecessaryBlockStatement inspection (suppressId `UnnecessaryCodeBlock`): reports the
 * left brace of a block statement written directly inside a method, constructor, initializer or
 * lambda body, or directly after a colon `case`/`default` label of a `switch`, and offers
 * "Unwrap block" to replace the braces with the statements inside.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION,
  JAVA_UNNECESSARY_BLOCK_STATEMENT_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { CLASS_BODIES, isMemberName } from "./reassigned";

const INTENTION_ID = "java.removeUnnecessaryBlock";
const INSPECT_DELAY = 300;
/** JetBrains' option field name; its bundle key is `ignore.branches.of.switch.statements`. */
const OPTION_IGNORE_SWITCH = "ignoreSwitchBranches";
const SOURCE = "Java";
/** Parents whose statement list is a code block a nested block statement can sit in. */
const BLOCK_PARENTS = new Set(["Block", "ConstructorBody"]);
/** Classes declared inside a method body. */
const LOCAL_TYPES = new Set(["ClassDeclaration", "InterfaceDeclaration", "RecordDeclaration", "EnumDeclaration"]);
/** Declarations whose `Definition` child names a variable, parameter or local class in the enclosing code. */
const SCOPED_DEFINITIONS = new Set([
  ...LOCAL_TYPES,
  "VariableDeclarator",
  "FormalParameter",
  "InferredParameters",
  "LambdaExpression",
  "ForSpec",
  "CatchFormalParameter",
  "TypePattern",
  "Resource",
  "EnumConstant",
]);
const LOOPS = new Set(["WhileStatement", "DoStatement", "ForStatement"]);
/** What a statement needs to contain to end other than by running off its end. */
const EXITS = new Set([...LOOPS, "ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"]);
const COMMENTS = new Set(["LineComment", "BlockComment"]);

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION);

const ignoresSwitchBranches = () =>
  inspectionOption(inspectionProfile(), JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION, OPTION_IGNORE_SWITCH);

/** A block statement whose braces are unnecessary; offsets are in the document. */
export interface UnnecessaryBlockStatement {
  /** Start of the block's left brace (the diagnostic range). */
  from: number;
  /** End of the left brace. */
  to: number;
  /** End of the whole block, after its closing brace. */
  blockTo: number;
  /** Whether the block directly follows a colon `case` or `default` label of a `switch`. */
  switchBranch: boolean;
  /** The edit that replaces the block with the statements inside it. */
  unwrap: { from: number; to: number; insert: string };
  /** Where the caret goes after unwrapping. */
  caret: number;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

const isComment = (node: SyntaxNode) => COMMENTS.has(node.name);

function previousStatement(node: SyntaxNode): SyntaxNode | null {
  let previous = node.prevSibling;
  while (previous && isComment(previous)) previous = previous.prevSibling;
  return previous;
}

/** Whether `block` is the first statement directly after a colon `case`/`default` label. */
function isSwitchBranch(block: SyntaxNode): boolean {
  const colon = previousStatement(block);
  if (!colon || colon.name !== ":") return false;
  return previousStatement(colon)?.name === "SwitchLabel";
}

/**
 * Whether `block` is the body of a `case … ->` rule. The grammar has no switch expressions, so in
 * `int r = switch (x) { … }` the rules are read as statements, each ending in a stray arrow.
 */
function isRuleBody(block: SyntaxNode, doc: Text): boolean {
  let end = block.from;
  for (;;) {
    while (end > 0 && /\s/.test(doc.sliceString(end - 1, end))) end--;
    const last = block.parent?.resolveInner(end, -1);
    if (!last || !isComment(last)) break;
    end = last.from;
  }
  return doc.sliceString(end - 2, end) === "->";
}

/** Whether `test` holds for a node in `node`, leaving out class and lambda bodies. */
function contains(node: SyntaxNode, test: (node: SyntaxNode) => boolean): boolean {
  if (test(node)) return true;
  if (CLASS_BODIES.has(node.name) || node.name === "LambdaExpression") return false;
  for (let child = node.firstChild; child; child = child.nextSibling) if (contains(child, test)) return true;
  return false;
}

/**
 * Names of the pattern variables that may stay in scope after `statement`, as `s` does after
 * `if (!(o instanceof String s)) return;`.
 */
function patternsAfter(statement: SyntaxNode, doc: Text): string[] {
  while (statement.name === "LabeledStatement" && statement.lastChild) statement = statement.lastChild;
  const isIf = statement.name === "IfStatement";
  if (!isIf && !LOOPS.has(statement.name)) return [];
  const negated = contains(statement, (node) => node.name === "LogicOp" && doc.sliceString(node.from, node.to) === "!");
  if (!negated && !(isIf && statement.getChild("else"))) return [];
  // The grammar reads `yield` as a name: `yield d;` is a declaration to it.
  const exits = (node: SyntaxNode) =>
    EXITS.has(node.name) || (!node.firstChild && doc.sliceString(node.from, node.to).trim() === "yield");
  if (isIf && !contains(statement, exits)) return [];
  const names: string[] = [];
  contains(statement, (node) => {
    const def = node.name === "TypePattern" ? node.getChild("Definition") : null;
    if (def) names.push(doc.sliceString(def.from, def.to));
    return false;
  });
  return names;
}

/** Names that unwrapping `block` brings into the enclosing scope. */
function blockDeclarations(block: SyntaxNode, doc: Text): Set<string> {
  const names = new Set<string>();
  const add = (def: SyntaxNode | null) => def && names.add(doc.sliceString(def.from, def.to));
  for (let child = block.firstChild; child; child = child.nextSibling) {
    if (LOCAL_TYPES.has(child.name)) add(child.getChild("Definition"));
    else if (child.name === "LocalVariableDeclaration")
      for (const declarator of child.getChildren("VariableDeclarator")) add(declarator.getChild("Definition"));
    else for (const name of patternsAfter(child, doc)) names.add(name);
  }
  return names;
}

/** Names of the variables and local classes declared anywhere in `parent` outside `child`; conservative on nested scopes. */
function parentDeclarations(parent: SyntaxNode, child: SyntaxNode, doc: Text): Set<string> {
  const names = new Set<string>();
  const visit = (node: SyntaxNode) => {
    if (node.from >= child.from && node.to <= child.to) return;
    // Fields and methods of a local or anonymous class are not in the enclosing block's scope.
    if (node !== parent && CLASS_BODIES.has(node.name)) return;
    if (node.name === "Definition" && SCOPED_DEFINITIONS.has(node.parent?.name ?? "")) {
      // The label of `case String x ->` is read as a lambda whose parameter is `String x`.
      names.add(doc.sliceString(node.from, node.to).split(/\s+/).at(-1)!);
      return;
    }
    for (let next = node.firstChild; next; next = next.nextSibling) visit(next);
  };
  visit(parent);
  return names;
}

/** Whether code after `block` mentions one of `names`, which there means something else, such as a field. */
function usedAfter(block: SyntaxNode, names: ReadonlySet<string>, doc: Text): boolean {
  const mentions = (node: SyntaxNode): boolean => {
    if (node.name === "TypeName" || (node.name === "Identifier" && !isMemberName(node)))
      return names.has(doc.sliceString(node.from, node.to));
    for (let child = node.firstChild; child; child = child.nextSibling) if (mentions(child)) return true;
    return false;
  };
  for (let next = block.nextSibling; next; next = next.nextSibling) if (mentions(next)) return true;
  return false;
}

/**
 * Conservative syntax-only `BlockUtils.containsConflictingDeclarations`, which also keeps the block
 * when a name declared in it would capture a use after it.
 */
function conflictsWithParent(parent: SyntaxNode, block: SyntaxNode, doc: Text, tree: Tree): boolean {
  const declared = blockDeclarations(block, doc);
  if (!declared.size) return false;
  // The rest of a long file may not be parsed yet, and a use of the name may be there.
  if (parent.to >= tree.length && tree.length < doc.length) return true;
  const outer = parentDeclarations(parent, block, doc);
  return [...declared].some((name) => outer.has(name)) || usedAfter(block, declared, doc);
}

function leadingWhitespace(text: string): number {
  const match = /^[ \t]*/.exec(text);
  return match ? match[0].length : 0;
}

interface Unwrap {
  from: number;
  to: number;
  insert: string;
}

/** The edit that removes an empty block and the space or line that held it. */
function emptyBlockEdit(block: SyntaxNode, doc: Text): Unwrap {
  const line = doc.lineAt(block.from);
  const before = doc.sliceString(line.from, block.from);
  const after = doc.sliceString(block.to, line.to);
  if (/^[ \t]*$/.test(before) && /^[ \t]*$/.test(after)) {
    const next = line.number < doc.lines ? doc.line(line.number + 1).from : line.to;
    return { from: line.from, to: next, insert: "" };
  }
  const previous = block.from > 0 ? doc.sliceString(block.from - 1, block.from) : "";
  const from = previous === " " || previous === "\t" ? block.from - 1 : block.from;
  return { from, to: block.to, insert: "" };
}

/** Removes the braces when they do not sit on clean lines of their own, aligning to the line's indent. */
function multiLineEdit(block: SyntaxNode, doc: Text, inner: string): Unwrap {
  const base = /^[ \t]*/.exec(doc.lineAt(block.from).text)?.[0] ?? "";
  const lines = inner.split("\n");
  // The first segment shares the line with `{`, so its leading spaces are not an indentation.
  const firstOnOpenLine = lines.length > 0 && lines[0]!.trim() !== "";
  if (!firstOnOpenLine && lines.length && lines[0]!.trim() === "") lines.shift();
  if (lines.length && lines.at(-1)!.trim() === "") lines.pop();
  const rest = firstOnOpenLine ? lines.slice(1) : lines;
  const content = rest.filter((line) => line.trim() !== "");
  const indent = content.length ? Math.min(...content.map(leadingWhitespace)) : 0;
  const out: string[] = [];
  if (firstOnOpenLine) out.push(lines[0]!.trim());
  let first = !firstOnOpenLine;
  for (const line of rest) {
    if (line.trim() === "") {
      out.push("");
      continue;
    }
    const stripped = line.slice(indent).trimEnd();
    if (first) {
      out.push(stripped.trim());
      first = false;
    } else {
      out.push(base + stripped);
    }
  }
  while (out.length && out[0] === "") out.shift();
  while (out.length && out.at(-1) === "") out.pop();
  const insert = out.join("\n");
  const after = doc.sliceString(block.to, doc.lineAt(block.to).to);
  const contentEnd = block.from + 1 + inner.trimEnd().length;
  if (after.trim() && block.resolveInner(contentEnd, -1).name === "LineComment") {
    // The code after the brace would become part of the comment.
    return { from: block.from, to: block.to + leadingWhitespace(after), insert: `${insert}\n${base}` };
  }
  return { from: block.from, to: block.to, insert };
}

function unwrapEdit(block: SyntaxNode, doc: Text): Unwrap | null {
  if (doc.sliceString(block.from, block.from + 1) !== "{") return null;
  if (doc.sliceString(block.to - 1, block.to) !== "}") return null;
  const inner = doc.sliceString(block.from + 1, block.to - 1);
  if (!inner.includes("\n")) {
    const text = inner.trim();
    return text ? { from: block.from, to: block.to, insert: text } : emptyBlockEdit(block, doc);
  }
  const openLine = doc.lineAt(block.from);
  const closeLine = doc.lineAt(block.to - 1);
  const before = doc.sliceString(openLine.from, block.from);
  const after = doc.sliceString(block.to, closeLine.to);
  const ownLines =
    openLine.number !== closeLine.number &&
    /^[ \t]*$/.test(before) &&
    /^[ \t]*$/.test(after) &&
    /^[ \t]*$/.test(doc.sliceString(block.from + 1, openLine.to)) &&
    /^[ \t]*$/.test(doc.sliceString(closeLine.from, block.to - 1));
  if (!ownLines) return multiLineEdit(block, doc, inner);
  const raw: string[] = [];
  for (let number = openLine.number + 1; number < closeLine.number; number++) raw.push(doc.line(number).text);
  const content = raw.filter((line) => line.trim() !== "");
  const indent = content.length ? Math.min(...content.map(leadingWhitespace)) : 0;
  const lines = raw.map((line) => (line.trim() === "" ? "" : before + line.slice(indent)));
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines.at(-1) === "") lines.pop();
  const next = closeLine.number < doc.lines ? doc.line(closeLine.number + 1).from : closeLine.to;
  if (!lines.length) return { from: openLine.from, to: next, insert: "" };
  return {
    from: openLine.from,
    to: next,
    insert: lines.join("\n") + (closeLine.number < doc.lines ? "\n" : ""),
  };
}

function findingOf(block: SyntaxNode, doc: Text, tree: Tree, ignoreSwitch: boolean): UnnecessaryBlockStatement | null {
  if (block.name !== "Block" || hasError(block) || isRuleBody(block, doc)) return null;
  const parent = block.parent;
  if (!parent) return null;
  let switchBranch = false;
  if (BLOCK_PARENTS.has(parent.name)) {
    if (conflictsWithParent(parent, block, doc, tree)) return null;
  } else if (parent.name === "SwitchBlock") {
    if (!isSwitchBranch(block)) return null;
    if (ignoreSwitch) return null;
    switchBranch = true;
    if (conflictsWithParent(parent, block, doc, tree)) return null;
  } else {
    return null;
  }
  const unwrap = unwrapEdit(block, doc);
  if (!unwrap) return null;
  return {
    from: block.from,
    to: block.from + 1,
    blockTo: block.to,
    switchBranch,
    unwrap,
    caret: unwrap.from,
  };
}

/** Every unnecessary block statement in `state`, in document order. */
export function unnecessaryBlockStatements(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  ignoreSwitchBranches: boolean = ignoresSwitchBranches(),
): UnnecessaryBlockStatement[] {
  const out: UnnecessaryBlockStatement[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "Block") return;
      // The rest of a long file may not be parsed yet.
      if (ref.to >= tree.length && tree.length < state.doc.length) return;
      const found = findingOf(ref.node, state.doc, tree, ignoreSwitchBranches);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The innermost reported block statement containing `pos`. */
export function unnecessaryBlockStatementAt(
  state: EditorState,
  pos: number,
  ignoreSwitchBranches: boolean = ignoresSwitchBranches(),
): UnnecessaryBlockStatement | null {
  const tree = syntaxTree(state);
  const seen = new Set<string>();
  const candidates: SyntaxNode[] = [];
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (node.name !== "Block" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (node.to >= tree.length && tree.length < state.doc.length) continue;
      candidates.push(node);
    }
  }
  candidates.sort((a, b) => a.to - a.from - (b.to - b.from));
  for (const node of candidates) {
    const found = findingOf(node, state.doc, tree, ignoreSwitchBranches);
    if (found) return found;
  }
  return null;
}

function apply(view: EditorView, found: UnnecessaryBlockStatement) {
  view.dispatch({
    changes: found.unwrap,
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

/** The action at the caret: replace the block statement's braces with the statements inside. */
export function javaUnnecessaryBlockStatementIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = unnecessaryBlockStatementAt(state, state.selection.main.head);
  if (!found) return [];
  const doc = state.doc;
  return [
    {
      id: INTENTION_ID,
      label: tx("Unwrap block"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
        const current = unnecessaryBlockStatementAt(view.state, view.state.selection.main.head);
        if (!current || current.from !== found.from || current.blockTo !== found.blockTo) return;
        apply(view, current);
      },
    },
  ];
}

function fixOf(view: EditorView, found: UnnecessaryBlockStatement, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Unwrap block"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const current = unnecessaryBlockStatements(view.state).find(
        (candidate) => candidate.from === found.from && candidate.blockTo === found.blockTo,
      );
      if (!current) return;
      apply(view, current);
    },
  };
}

/** The fix for each unnecessary block statement of the diagnostic range `from..to`. */
export function javaUnnecessaryBlockStatementFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return unnecessaryBlockStatements(state)
    .filter((found) => found.from <= to && found.to >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: UnnecessaryBlockStatement): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    // As for other INFORMATION inspections, the `none` profile level maps this "info" to a hint.
    severity: "info",
    message: tx("Braces around this statement are unnecessary"),
    source: SOURCE,
    code: JAVA_UNNECESSARY_BLOCK_STATEMENT_INSPECTION,
  };
}

class UnnecessaryBlockStatementPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_UNNECESSARY_BLOCK_STATEMENT_PRODUCER);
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
    setFileDiagnostics(this.path, JAVA_UNNECESSARY_BLOCK_STATEMENT_PRODUCER, items);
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
    const items = unnecessaryBlockStatements(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, JAVA_UNNECESSARY_BLOCK_STATEMENT_PRODUCER, items)]);
  }
}

/** Reports unnecessary code blocks in Java files. */
export function unnecessaryBlockStatementExtension(): Extension {
  return ViewPlugin.fromClass(UnnecessaryBlockStatementPlugin);
}
