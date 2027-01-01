/**
 * IntelliJ's UnnecessarySemicolon inspection: reports semicolons that end nothing, such as the second
 * one in `foo();;` or the one after a method's `}`, and offers "Remove unnecessary semicolon".
 *
 * As in IntelliJ, an empty statement that is the body of an `if`, a loop or a label is left alone, and
 * so is a semicolon between imports.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { IterMode, type SyntaxNode, type SyntaxNodeRef, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_UNNECESSARY_SEMICOLON_INSPECTION,
  JAVA_UNNECESSARY_SEMICOLON_PRODUCER,
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "java.removeUnnecessarySemicolon";
const INSPECT_DELAY = 300;
/** Nodes where a semicolon of its own is an empty statement or declaration. */
const CONTAINERS = new Set([
  "Program",
  "ClassBody",
  "InterfaceBody",
  "RecordBody",
  "EnumBodyDeclarations",
  "ConstructorBody",
  "Block",
  "SwitchBlock",
]);
const COMMENTS = new Set(["LineComment", "BlockComment"]);

const isOn = () =>
  inspectionProfile()[JAVA_UNNECESSARY_SEMICOLON_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_UNNECESSARY_SEMICOLON_INSPECTION);

const ignoresEnumConstants = () =>
  inspectionOption(inspectionProfile(), JAVA_UNNECESSARY_SEMICOLON_INSPECTION, "ignoreAfterEnumConstants");

function previousOf(node: SyntaxNode): SyntaxNode | null {
  let previous = node.prevSibling;
  while (previous && COMMENTS.has(previous.name)) previous = previous.prevSibling;
  return previous;
}

function nextOf(node: SyntaxNode): SyntaxNode | null {
  let next = node.nextSibling;
  while (next && COMMENTS.has(next.name)) next = next.nextSibling;
  return next;
}

/** Whether `error` is the `class` of `A.class`, which the grammar marks although it is valid. */
const isClassLiteral = (error: SyntaxNode) =>
  error.firstChild?.name === "class" &&
  error.prevSibling?.name === "." &&
  error.parent?.name === "ObjectCreationExpression";

/** Whether `test` holds for a node in `node`. */
function contains(node: SyntaxNode, test: (ref: SyntaxNodeRef) => boolean): boolean {
  let found = false;
  node.cursor(IterMode.IgnoreMounts).iterate((ref) => {
    found ||= test(ref);
    return !found;
  });
  return found;
}

const hasError = (node: SyntaxNode) => contains(node, (ref) => ref.type.isError && !isClassLiteral(ref.node));

/** Whether `node` breaks off with a syntax error, so what follows may belong to it. */
function endsWithError(node: SyntaxNode | null): boolean {
  for (let last = node; last; last = last.lastChild) if (last.type.isError) return true;
  return false;
}

/**
 * Whether the code before `semicolon` is complete without it. The grammar has no switch expressions:
 * it reads `int r = switch (x) { … };` as a broken declaration, a block and a semicolon of its own.
 */
function followsCompleteCode(semicolon: SyntaxNode): boolean {
  let previous = previousOf(semicolon);
  // The second one of `for (int i = switch (x) { … }; ; )` is no better than the first.
  while (previous?.name === ";") previous = previousOf(previous);
  return !previous || (!hasError(previous) && !endsWithError(previousOf(previous)));
}

/**
 * Whether `semicolon` is all that `case Integer i: ; default: …` runs before the next label. Without
 * it the two labels share their code, and a label with a pattern can't.
 */
function separatesPattern(semicolon: SyntaxNode): boolean {
  if (nextOf(semicolon)?.name !== "SwitchLabel") return false;
  const colon = previousOf(semicolon);
  const label = colon?.name === ":" ? previousOf(colon) : null;
  // The grammar knows no patterns in labels: `Integer i` is an error, `List<String> l` two comparisons.
  return !!label && (hasError(label) || contains(label, ({ name }) => name === "CompareOp"));
}

/** Whether the next thing after `semicolon` is an import; javac rejects the semicolon there itself. */
function isBeforeImport(semicolon: SyntaxNode): boolean {
  let next = nextOf(semicolon);
  while (next?.name === ";") next = nextOf(next);
  return next?.name === "ImportDeclaration";
}

function isUnnecessary(semicolon: SyntaxNode, ignoreAfterEnumConstants: boolean): boolean {
  const { parent } = semicolon;
  if (!parent) return false;
  if (parent.name === "ResourceSpecification") return nextOf(semicolon)?.name === ")" && followsCompleteCode(semicolon);
  if (!CONTAINERS.has(parent.name)) return false;
  // After some errors the parser loses the structure and puts everything directly in the file.
  if (parent.name === "Program" && parent.getChild("{")) return false;
  if (parent.name === "EnumBodyDeclarations" && !previousOf(semicolon)) {
    // The first semicolon ends the constants; without members after it, nothing needs that.
    if (ignoreAfterEnumConstants || nextOf(semicolon) || nextOf(parent)?.name !== "}") return false;
    const constants = previousOf(parent);
    return !constants || !hasError(constants);
  }
  return followsCompleteCode(semicolon) && !isBeforeImport(semicolon) && !separatesPattern(semicolon);
}

/** The start of every unnecessary semicolon in `state`, in document order. */
export function unnecessarySemicolons(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  ignoreAfterEnumConstants = false,
): number[] {
  const out: number[] = [];
  tree.iterate({
    // Not the code injected into string literals.
    mode: IterMode.IgnoreMounts,
    enter(ref) {
      if (ref.name !== ";") return;
      // The rest of a long file may not be parsed yet.
      if (ref.to >= tree.length && tree.length < state.doc.length) return;
      if (isUnnecessary(ref.node, ignoreAfterEnumConstants)) out.push(ref.from);
    },
  });
  return out;
}

/** What to delete with the semicolon at `at`: its line when it is alone there, else the space it leaves. */
export function semicolonRemoval(doc: Text, at: number): { from: number; to: number } {
  const line = doc.lineAt(at);
  const before = line.text.slice(0, at - line.from);
  const after = line.text.slice(at + 1 - line.from);
  if (!before.trim()) {
    if (after.trim()) return { from: at, to: line.to - after.trimStart().length };
    if (line.number < doc.lines) return { from: line.from, to: line.to + 1 };
    return { from: Math.max(line.from - 1, 0), to: line.to };
  }
  const spaced = !after || /^[\s)]/.test(after);
  return { from: spaced ? line.from + before.trimEnd().length : at, to: at + 1 };
}

function fixesOf(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !isOn()) return [];
  return unnecessarySemicolons(state, syntaxTree(state), ignoresEnumConstants())
    .filter((at) => at <= to && at + 1 >= from)
    .map((at) => ({
      id: INTENTION_ID,
      label: tx("Remove unnecessary semicolon"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup was open.
        if (view.state.doc !== state.doc || view.state.readOnly || docOf(view)?.readOnly) return;
        view.dispatch({ changes: semicolonRemoval(state.doc, at), userEvent: "input", scrollIntoView: true });
      },
    }));
}

/** The action at the caret: remove the unnecessary semicolon beside it. */
export function javaUnnecessarySemicolonIntentions(view: EditorView): ContributedIntention[] {
  const { empty, head } = view.state.selection.main;
  // Between two of them, one is enough.
  return empty ? fixesOf(view, head, head).slice(0, 1) : [];
}

/** The fix for each unnecessary semicolon of the diagnostic range `from..to`, unless `problem` is another one. */
export const javaUnnecessarySemicolonFixes = (view: EditorView, from: number, to: number, problem?: Diagnostic) =>
  problem && problem.code !== JAVA_UNNECESSARY_SEMICOLON_INSPECTION ? [] : fixesOf(view, from + 1, to - 1);

class UnnecessarySemicolonPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_UNNECESSARY_SEMICOLON_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    // The grammar can load, or finish a long file, after the file is opened.
    if (u.docChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JAVA_UNNECESSARY_SEMICOLON_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const { state } = this.view;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    const items = unnecessarySemicolons(state, tree, ignoresEnumConstants()).map((at): Diagnostic => ({
      range: offsetsToRange(state.doc, at, at + 1),
      severity: "warning",
      message: tx`Unnecessary semicolon ';'`,
      source: "Java",
      code: JAVA_UNNECESSARY_SEMICOLON_INSPECTION,
      unnecessary: true,
    }));
    this.publish(items);
  }
}

/** Reports unnecessary semicolons in Java files. */
export function unnecessarySemicolonExtension(): Extension {
  return ViewPlugin.fromClass(UnnecessarySemicolonPlugin);
}
