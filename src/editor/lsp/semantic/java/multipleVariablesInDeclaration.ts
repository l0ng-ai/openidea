/**
 * IntelliJ's MultipleVariablesInDeclaration inspection and its "Split into separate declarations"
 * quick fix.
 *
 * Reports a local variable declaration or field with two or more declarators. As in IntelliJ, the
 * default level only offers the fix and highlights nothing; a profile can raise it. At a raised
 * level the first variable's name is highlighted, except for the declarations an option leaves at
 * the "no highlighting" level, which are not reported: a `for` initializer with "Ignore 'for' loop declarations" on (the
 * default), and variables of the same dimensions with "Only warn on different array dimensions in a
 * single declaration" on.
 *
 * The check reads only the syntax tree. Enum constants, enhanced `for` and try-with-resources
 * declarations are left alone. The fix keeps modifiers and annotations on every declaration, moves
 * C-style array brackets into the type, and keeps comments between declarators with the declarator
 * they precede; when a comment sits in the type or a declaration is incomplete, the fix is skipped.
 * A `for` initializer keeps its first variable in the header, or its last when the initializers have to
 * run in their order, moving the rest before the loop. A loop that is not directly in a statement list
 * (a block, constructor body, switch block or top-level snippet) is wrapped in a block first, and so is
 * one followed by code that uses the name of a moved variable. A labeled `for` loop gets no fix, since
 * wrapping it would move the label off the loop and break `continue label`.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
  JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "java.splitMultipleVariablesInDeclaration";
const INSPECT_DELAY = 300;
/** Declarations the inspection visits; enum constants are separate nodes and stay alone. */
const DECLARATIONS = new Set(["LocalVariableDeclaration", "FieldDeclaration", "ConstantDeclaration"]);
/** Parents whose statement lists can take a declaration before a `for` without wrapping it. */
const STATEMENT_LISTS = new Set(["Program", "Block", "ConstructorBody", "SwitchBlock"]);
/** Expressions that can change what another initializer reads. */
const EFFECTS = new Set(["MethodInvocation", "ObjectCreationExpression", "AssignmentExpression", "UpdateExpression"]);
const IDENTIFIER_START = /[A-Za-z_$\u0080-\uffff]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$\u0080-\uffff]/;

export interface MultipleVariablesOptions {
  ignoreForLoopDeclarations: boolean;
  onlyWarnArrayDimensions: boolean;
}

/** The option defaults from the inspection spec. */
export const DEFAULT_MULTIPLE_VARIABLES_OPTIONS: MultipleVariablesOptions = {
  ignoreForLoopDeclarations: true,
  onlyWarnArrayDimensions: false,
};

export type MultipleVariablesDeclarationKind = "local" | "field" | "for";

/** Declarators a declaration introduces. */
export interface MultipleVariablesInDeclaration {
  /** Start of the first declarator's name (the diagnostic range for a warning). */
  from: number;
  /** End of the first declarator's name. */
  to: number;
  /** Start of the whole declaration (the diagnostic range without highlighting). */
  statementFrom: number;
  /** End of the whole declaration, after its semicolon. */
  statementTo: number;
  /** The declared variable names, in order. */
  names: string[];
  kind: MultipleVariablesDeclarationKind;
  /** The severity the inspection reports the finding at before the profile remaps it. */
  severity: "warning" | "hint";
  /** The inspection's problem message for the finding. */
  message: string;
  /** The edit that splits the declaration; absent when a comment makes the fix unsafe. */
  change?: { from: number; to: number; insert: string };
}

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION);

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

interface Scanned {
  /** Comments in order, without newlines for line comments. */
  comments: string[];
  /** The rest of the text, comments removed. */
  rest: string;
}

/** Splits `text` into comments and remaining code, skipping string, character and text-block literals. */
function scanComments(text: string): Scanned {
  const comments: string[] = [];
  let rest = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' && text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      const stop = end < 0 ? text.length : end + 3;
      rest += text.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") i += 2;
        else i++;
      }
      i = Math.min(text.length, i + 1);
      rest += text.slice(start, i);
      continue;
    }
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      comments.push(text.slice(i, stop));
      i = stop;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      comments.push(text.slice(i, stop));
      i = stop;
      continue;
    }
    rest += c;
    i++;
  }
  return { comments, rest };
}

/** Identifier names in `text`, skipping comments and literals (a conservative dependency check). */
function identifiersIn(text: string): Set<string> {
  const ids = new Set<string>();
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' && text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") i += 2;
        else i++;
      }
      i = Math.min(text.length, i + 1);
      continue;
    }
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c >= "0" && c <= "9") {
      while (i < text.length && /[0-9A-Za-z_.]/.test(text[i]!)) i++;
      continue;
    }
    if (IDENTIFIER_START.test(c)) {
      const start = i;
      i++;
      while (i < text.length && IDENTIFIER_PART.test(text[i]!)) i++;
      ids.add(text.slice(start, i));
      continue;
    }
    i++;
  }
  return ids;
}

/** The indentation of the line containing `pos`. */
function lineIndentOf(doc: Text, pos: number): string {
  return /^[ \t]*/.exec(doc.lineAt(pos).text)![0];
}

function normalizeDimension(doc: Text, node: SyntaxNode): string {
  return doc
    .sliceString(node.from, node.to)
    .trim()
    .replace(/\[\s+\]/g, "[]");
}

interface DeclaratorParts {
  nameNode: SyntaxNode;
  name: string;
  /** C-style array brackets, normalized (`[]`, `[][]`). */
  dims: string;
  /** The initializer and any text from the end of the name/brackets to the declarator end. */
  rest: string;
  /** False when a comment sits among the name's array brackets, where the fix cannot keep it. */
  safe: boolean;
}

function declaratorParts(doc: Text, node: SyntaxNode): DeclaratorParts | null {
  const nameNode = node.getChild("Definition");
  if (!nameNode || nameNode.to <= nameNode.from) return null;
  const dimensions = node.getChildren("Dimension");
  let dims = "";
  for (const dimension of dimensions) {
    const part = normalizeDimension(doc, dimension);
    if (!dims) dims = part;
    else dims += part.startsWith("@") ? ` ${part}` : part;
  }
  const end = dimensions.length ? dimensions[dimensions.length - 1]!.to : nameNode.to;
  const bracketText = dimensions.length ? doc.sliceString(nameNode.to, end) : "";
  return {
    nameNode,
    name: doc.sliceString(nameNode.from, nameNode.to),
    dims,
    rest: doc.sliceString(end, node.to),
    safe: scanComments(bracketText).comments.length === 0,
  };
}

/** The end of the element type of `type`: each annotated pair of brackets nests another `ArrayType`. */
export function elementTypeEnd(type: SyntaxNode): number {
  let element = type;
  while (element.name === "ArrayType" && element.firstChild) element = element.firstChild;
  return element.to;
}

/** `baseType` with the brackets of a name, which are the outer ones, before its own from `at` on. */
function typeWithDims(baseType: string, at: number, dims: string): string {
  if (!dims) return baseType;
  return `${baseType.slice(0, at)}${dims.startsWith("@") ? " " : ""}${dims}${baseType.slice(at)}`;
}

function withLeading(comments: readonly string[], text: string, indent: string): string {
  let out = "";
  for (const comment of comments) {
    if (comment.startsWith("//")) out += `${comment}\n${indent}`;
    else out += `${comment} `;
  }
  return out + text;
}

function containsTextBlock(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name }) => {
    if (name === "TextBlock") found = true;
  });
  return found;
}

/** Moves later lines one indent unit right (never inside a text block, whose caller avoids shifting). */
function shiftLines(text: string, unit: string): string {
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim()) lines[i] = unit + lines[i]!;
  }
  return lines.join("\n");
}

function dependsOnEarlier(doc: Text, node: SyntaxNode, earlier: ReadonlySet<string>): boolean {
  const nameNode = node.getChild("Definition");
  if (!nameNode) return true;
  for (const id of identifiersIn(doc.sliceString(nameNode.to, node.to))) if (earlier.has(id)) return true;
  return false;
}

function contains(node: SyntaxNode, matches: (name: string) => boolean): boolean {
  let found = false;
  node.cursor().iterate(({ name }) => {
    if (matches(name)) found = true;
  });
  return found;
}

/** Whether running the initializer of `first` after those of `later` could give other values. */
function orderMatters(first: SyntaxNode, later: readonly SyntaxNode[]): boolean {
  const hasEffects = (node: SyntaxNode) => contains(node, (name) => EFFECTS.has(name));
  const reads = (node: SyntaxNode) =>
    contains(node, (name) => EFFECTS.has(name) || name === "Identifier" || name === "this");
  return (hasEffects(first) && later.some(reads)) || (reads(first) && later.some(hasEffects));
}

/** Whether the code after `statement` in its statement list has, or may have, a variable called one of `names`. */
function usedAfter(doc: Text, statement: SyntaxNode, names: ReadonlySet<string>): boolean {
  let root = statement;
  while (root.parent) root = root.parent;
  // The rest of a long file may not be parsed yet.
  if (root.to < doc.length && statement.parent!.to >= root.to) return true;
  let found = false;
  for (let next = statement.nextSibling; next && !found; next = next.nextSibling) {
    // The grammar has no patterns in `case String n ->`.
    if (hasError(next)) {
      for (const id of identifiersIn(doc.sliceString(next.from, next.to))) if (names.has(id)) found = true;
      continue;
    }
    next.cursor().iterate(({ name, from, to, node }) => {
      if (found || !["Identifier", "Definition", "TypeName"].includes(name)) return;
      // `a.n` and `n()` don't name a variable.
      if (node.prevSibling?.name === "." || node.parent?.name === "MethodName") return;
      found = names.has(doc.sliceString(from, to));
    });
  }
  return found;
}

function changeOf(
  doc: Text,
  node: SyntaxNode,
  declaratorNodes: SyntaxNode[],
  parts: DeclaratorParts[],
  kind: MultipleVariablesDeclarationKind,
  unit: string,
): { from: number; to: number; insert: string } | undefined {
  if (parts.some((part) => !part.safe)) return undefined;
  const leading: string[][] = declaratorNodes.map(() => []);
  for (let i = 0; i < declaratorNodes.length - 1; i++) {
    const scanned = scanComments(doc.sliceString(declaratorNodes[i]!.to, declaratorNodes[i + 1]!.from));
    if (scanned.rest.trim() !== ",") return undefined;
    leading[i + 1] = scanned.comments;
  }
  const lastNode = declaratorNodes[declaratorNodes.length - 1]!;
  const tail = scanComments(doc.sliceString(lastNode.to, node.to - 1));
  if (tail.rest.trim() !== "") return undefined;
  if (tail.comments.some((comment) => comment.startsWith("//"))) return undefined;
  const tailText = tail.comments.length ? ` ${tail.comments.join(" ")}` : "";

  const head = doc.sliceString(node.from, declaratorNodes[0]!.from);
  if (scanComments(head).comments.length) return undefined;
  const baseType = head.trimEnd();
  if (!baseType.trim()) return undefined;
  const arrayType = node.getChild("ArrayType");
  const dimsAt = arrayType ? elementTypeEnd(arrayType) - node.from : baseType.length;
  const lastIndex = parts.length - 1;
  const declarationText = (part: DeclaratorParts, tailComment: string) =>
    `${typeWithDims(baseType, dimsAt, part.dims)} ${part.name}${part.rest}${tailComment}`;

  if (kind !== "for") {
    const indent = lineIndentOf(doc, node.from);
    const pieces = parts.map((part, i) =>
      withLeading(leading[i]!, `${declarationText(part, i === lastIndex ? tailText : "")};`, indent),
    );
    return { from: node.from, to: node.to, insert: pieces.join(`\n${indent}`) };
  }

  const spec = node.parent;
  const forNode = spec?.parent;
  if (spec?.name !== "ForSpec" || forNode?.name !== "ForStatement") return undefined;
  // Wrapping a labeled loop in a block would put the label on the block, where `continue label` no longer compiles.
  if (forNode.parent?.name === "LabeledStatement") return undefined;

  const [first, ...later] = declaratorNodes;
  // Moved in front of the first variable, a later one would also hide a field its initializer reads.
  let dependent =
    orderMatters(first!, later) || dependsOnEarlier(doc, first!, new Set(parts.slice(1).map((part) => part.name)));
  const earlier = new Set<string>();
  for (let i = 0; i < declaratorNodes.length; i++) {
    const part = parts[i]!;
    if (i > 0 && dependsOnEarlier(doc, declaratorNodes[i]!, earlier)) dependent = true;
    earlier.add(part.name);
  }
  const keptIndex = dependent ? lastIndex : 0;
  const kept = parts[keptIndex]!;
  const keptTail = keptIndex === lastIndex ? tailText : "";
  const keptDecl = `${withLeading(leading[keptIndex]!, declarationText(kept, keptTail), "")};`;
  const newForText = doc.sliceString(forNode.from, node.from) + keptDecl + doc.sliceString(node.to, forNode.to);

  const moved = parts.map((part, i) => ({ part, i })).filter(({ i }) => i !== keptIndex);
  const movedText = (indent: string) =>
    moved
      .map(({ part, i }) =>
        withLeading(leading[i]!, `${declarationText(part, i === lastIndex ? tailText : "")};`, indent),
      )
      .join(`\n${indent}`);

  const forIndent = lineIndentOf(doc, forNode.from);
  const movedNames = new Set(moved.map(({ part }) => part.name));
  if (STATEMENT_LISTS.has(forNode.parent?.name ?? "") && !usedAfter(doc, forNode, movedNames)) {
    return { from: forNode.from, to: forNode.to, insert: `${movedText(forIndent)}\n${forIndent}${newForText}` };
  }

  const inner = forIndent + unit;
  const movedInner = movedText(inner);
  const forText = containsTextBlock(forNode) ? newForText : shiftLines(newForText, unit);
  const lines: string[] = [];
  if (movedInner) lines.push(`${inner}${movedInner}`);
  lines.push(`${inner}${forText}`);
  return { from: forNode.from, to: forNode.to, insert: `{\n${lines.join("\n")}\n${forIndent}}` };
}

function findingOf(
  doc: Text,
  node: SyntaxNode,
  options: MultipleVariablesOptions,
  unit: string,
): MultipleVariablesInDeclaration | null {
  if (!DECLARATIONS.has(node.name) || hasError(node)) return null;
  // A malformed declaration without its semicolon is not reported.
  if (doc.sliceString(node.to - 1, node.to) !== ";") return null;
  const declaratorNodes = node.getChildren("VariableDeclarator");
  if (declaratorNodes.length < 2) return null;
  const parts: DeclaratorParts[] = [];
  for (const declarator of declaratorNodes) {
    const part = declaratorParts(doc, declarator);
    if (!part) return null;
    parts.push(part);
  }

  const inFor =
    node.name === "LocalVariableDeclaration" &&
    node.parent?.name === "ForSpec" &&
    node.parent.parent?.name === "ForStatement";
  const kind: MultipleVariablesDeclarationKind =
    node.name === "LocalVariableDeclaration" ? (inFor ? "for" : "local") : "field";
  const dimsDiffer = parts.some((part) => part.dims !== parts[0]!.dims);
  let severity: "warning" | "hint" = "warning";
  if (inFor && options.ignoreForLoopDeclarations) severity = "hint";
  else if (options.onlyWarnArrayDimensions) severity = dimsDiffer ? "warning" : "hint";
  const message = options.onlyWarnArrayDimensions
    ? tx("Variables with different array dimension in one declaration")
    : tx("Multiple variables in one declaration");

  const finding: MultipleVariablesInDeclaration = {
    from: parts[0]!.nameNode.from,
    to: parts[0]!.nameNode.to,
    statementFrom: node.from,
    statementTo: node.to,
    names: parts.map((part) => part.name),
    kind,
    severity,
    message,
  };
  const change = changeOf(doc, node, declaratorNodes, parts, kind, unit);
  if (change) finding.change = change;
  return finding;
}

/** Every multiple-variable declaration in `state`, in document order. */
export function multipleVariablesInDeclarations(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  options: MultipleVariablesOptions = DEFAULT_MULTIPLE_VARIABLES_OPTIONS,
): MultipleVariablesInDeclaration[] {
  const unit = state.facet(indentUnit);
  const out: MultipleVariablesInDeclaration[] = [];
  tree.iterate({
    enter(ref) {
      if (!DECLARATIONS.has(ref.name)) return;
      // The rest of a long file may not be parsed yet.
      if (ref.to >= tree.length && tree.length < state.doc.length) return;
      const found = findingOf(state.doc, ref.node, options, unit);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.statementFrom - b.statementFrom);
}

/** The multiple-variable declaration containing `pos`. */
export function multipleVariablesInDeclarationAt(
  state: EditorState,
  pos: number,
  options: MultipleVariablesOptions = DEFAULT_MULTIPLE_VARIABLES_OPTIONS,
): MultipleVariablesInDeclaration | null {
  const tree = syntaxTree(state);
  const unit = state.facet(indentUnit);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (!DECLARATIONS.has(node.name) || pos < node.from || pos > node.to) continue;
      if (node.to >= tree.length && tree.length < state.doc.length) continue;
      const found = findingOf(state.doc, node, options, unit);
      if (found) return found;
    }
  }
  return null;
}

function apply(view: EditorView, found: MultipleVariablesInDeclaration) {
  if (!found.change) return;
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.change.from },
    userEvent: "input",
    scrollIntoView: true,
  });
}

const sameFinding = (a: MultipleVariablesInDeclaration, b: MultipleVariablesInDeclaration) =>
  a.from === b.from && a.to === b.to && a.statementFrom === b.statementFrom && a.statementTo === b.statementTo;

/** The action at the caret: split the declaration into one declaration per variable. */
export function javaMultipleVariablesInDeclarationIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = multipleVariablesInDeclarationAt(state, state.selection.main.head);
  if (!found?.change) return [];
  const doc = state.doc;
  return [
    {
      id: INTENTION_ID,
      label: tx("Split into separate declarations"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
        const current = multipleVariablesInDeclarationAt(view.state, view.state.selection.main.head);
        if (!current?.change || !sameFinding(current, found)) return;
        apply(view, current);
      },
    },
  ];
}

function fixOf(view: EditorView, found: MultipleVariablesInDeclaration, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Split into separate declarations"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const current = multipleVariablesInDeclarations(view.state).find((candidate) => sameFinding(candidate, found));
      if (!current?.change) return;
      apply(view, current);
    },
  };
}

/** The fix for each multiple-variable declaration overlapping the range `from..to`. */
export function javaMultipleVariablesInDeclarationFixes(
  view: EditorView,
  from: number,
  to: number,
): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return multipleVariablesInDeclarations(state)
    .filter((found) => found.change && found.statementFrom <= to && found.statementTo >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: MultipleVariablesInDeclaration, profile: ProfileOverrides): Diagnostic {
  const level = profile[JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION]?.severity ?? "none";
  const whole = level === "none";
  const from = whole ? found.statementFrom : found.from;
  const to = whole ? found.statementTo : found.to;
  return {
    range: offsetsToRange(text, from, to),
    severity: found.severity,
    message: found.message,
    source: "Java",
    code: JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
  };
}

class MultipleVariablesInDeclarationPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_PRODUCER);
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
    setFileDiagnostics(this.path, JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_PRODUCER, items);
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
    const profile = inspectionProfile();
    const options: MultipleVariablesOptions = {
      ignoreForLoopDeclarations: inspectionOption(
        profile,
        JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
        "ignoreForLoopDeclarations",
      ),
      onlyWarnArrayDimensions: inspectionOption(
        profile,
        JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_INSPECTION,
        "onlyWarnArrayDimensions",
      ),
    };
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    // What an option exempts has no highlighting at any level; the action at the caret still splits it.
    const items = multipleVariablesInDeclarations(state, tree, options)
      .filter((found) => found.severity === "warning")
      .map((found) => diagnosticOf(state.doc, found, profile));
    this.publish([...applyProfile(profile, JAVA_MULTIPLE_VARIABLES_IN_DECLARATION_PRODUCER, items)]);
  }
}

/** Reports multiple variables in one declaration in Java files. */
export function multipleVariablesInDeclarationExtension(): Extension {
  return ViewPlugin.fromClass(MultipleVariablesInDeclarationPlugin);
}
