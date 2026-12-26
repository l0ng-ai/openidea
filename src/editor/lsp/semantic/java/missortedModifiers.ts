/**
 * IntelliJ's MissortedModifiers inspection (suppressId `MissortedModifiers`): reports a modifier
 * list whose annotations or keyword modifiers are not in the canonical JetBrains order, such as
 * `static public final int X = 1;` or `public @Deprecated void f()`, and offers "Sort modifiers".
 *
 * Canonical keyword order follows JetBrains' `ModifierListUtil`: `public`, `protected`, `private`,
 * `abstract`, `default`, `static`, `final`, `transient`, `volatile`, `synchronized`, `native`,
 * `strictfp`, `transitive`, `sealed`, `non-sealed`. `@lezer/java` parses `non-sealed` as two tokens
 * (`non`, `sealed`), which are combined here. Modifiers of `requires` statements in a `module-info`
 * are tokens in `ModuleDirective`, not a `Modifiers` node, and are not checked.
 *
 * Annotations cannot be classified as declaration or TYPE_USE annotations without resolving
 * `@Target`. With "Check annotation order" on (the default), annotations after keyword modifiers
 * are moved before them only when the annotation is not directly before a type, as in
 * `public @Deprecated void f()`, which becomes `@Deprecated public void f()`. A modifier list that
 * ends with annotations directly before a type, such as `public @Nullable String f()`, keeps those
 * annotations in place; only its keyword modifiers are checked and sorted, so `static public
 * @Nullable String f()` becomes `public static @Nullable String f()` while `public @Nullable
 * String f()` is left alone. With the option off, annotations always stay in their slots and only
 * the keyword modifiers are sorted. The "TYPE_USE annotations follow generation options" option
 * (`typeUseWithType`, off by default) is stored in the profile like the JetBrains option, but has
 * no effect here: the conservative rule above applies whether it is on or off.
 *
 * A comment between modifiers keeps the list from being reported or fixed, since moving modifier
 * tokens could move the comment. The fix reorders the modifier tokens (and rearranges safe
 * annotations when enabled) in place, keeping the whitespace between slots so the rest of the file
 * is untouched. As in JetBrains, INFORMATION means no highlighting by default (`none` maps to the
 * hint severity); Alt+Enter still offers the fix, and a profile can raise the level.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_MISSORTED_MODIFIERS_INSPECTION,
  JAVA_MISSORTED_MODIFIERS_PRODUCER,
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

const INTENTION_ID = "java.sortModifiers";
const INSPECT_DELAY = 300;
const SOURCE = "Java";
/** JetBrains option field names. */
const OPTION_REQUIRE_ANNOTATIONS_FIRST = "m_requireAnnotationsFirst";
const OPTION_TYPE_USE_WITH_TYPE = "typeUseWithType";
/** The canonical modifier order from JetBrains' `ModifierListUtil`. */
const MODIFIER_ORDER = [
  "public",
  "protected",
  "private",
  "abstract",
  "default",
  "static",
  "final",
  "transient",
  "volatile",
  "synchronized",
  "native",
  "strictfp",
  "transitive",
  "sealed",
  "non-sealed",
];
const MODIFIER_RANK = new Map(MODIFIER_ORDER.map((modifier, index) => [modifier, index]));
/** Direct modifier token children of `Modifiers`; `non-sealed` is combined separately. */
const KEYWORD_MODIFIERS = new Set([
  "public",
  "protected",
  "private",
  "abstract",
  "default",
  "static",
  "final",
  "transient",
  "volatile",
  "synchronized",
  "native",
  "strictfp",
  "transitive",
  "sealed",
]);
const ANNOTATIONS = new Set(["Annotation", "MarkerAnnotation"]);
/** Declarations whose `Modifiers` child sits before a type, where an annotation may be TYPE_USE. */
const TYPE_PARENTS = new Set([
  "FieldDeclaration",
  "ConstantDeclaration",
  "LocalVariableDeclaration",
  "FormalParameter",
  "SpreadParameter",
  "RecordComponent",
  "Resource",
  "CatchFormalParameter",
  "AnnotationTypeElementDeclaration",
  "TypePattern",
  "ForSpec",
]);
/** Declarations whose `Modifiers` child is followed by a keyword or a name, never a type. */
const SAFE_PARENTS = new Set([
  "ClassDeclaration",
  "InterfaceDeclaration",
  "EnumDeclaration",
  "RecordDeclaration",
  "AnnotationTypeDeclaration",
  "ConstructorDeclaration",
  "CompactConstructorDeclaration",
  "EnumConstant",
]);

export interface MissortedModifiersOptions {
  /** Require annotations before keyword modifiers (JetBrains' `m_requireAnnotationsFirst`). */
  requireAnnotationsFirst: boolean;
  /** JetBrains' `typeUseWithType`; stored, but OpenIDEA cannot resolve `@Target`. */
  typeUseWithType: boolean;
}

/** The option defaults from the inspection spec. */
export const DEFAULT_MISSORTED_MODIFIERS_OPTIONS: MissortedModifiersOptions = {
  requireAnnotationsFirst: true,
  typeUseWithType: false,
};

/** A modifier list that is not in canonical order; offsets are in the document. */
export interface MissortedModifiers {
  /** Start of the first modifier or annotation (the diagnostic range). */
  from: number;
  /** End of the last modifier or annotation. */
  to: number;
  /** The expected sorted modifier list text, e.g. `public static final`. */
  expected: string;
  /** The edit that sorts the modifiers, or null when no safe reordering exists. */
  change: ChangeSpec | null;
}

interface ModifierItem {
  kind: "annotation" | "keyword";
  from: number;
  to: number;
  value: string;
}

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_MISSORTED_MODIFIERS_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_MISSORTED_MODIFIERS_INSPECTION);

/** The inspection's options under `profile`. */
export function missortedModifiersOptions(profile: ProfileOverrides = inspectionProfile()): MissortedModifiersOptions {
  return {
    requireAnnotationsFirst: inspectionOption(
      profile,
      JAVA_MISSORTED_MODIFIERS_INSPECTION,
      OPTION_REQUIRE_ANNOTATIONS_FIRST,
    ),
    typeUseWithType: inspectionOption(profile, JAVA_MISSORTED_MODIFIERS_INSPECTION, OPTION_TYPE_USE_WITH_TYPE),
  };
}

const isComment = (node: SyntaxNode) => node.name === "LineComment" || node.name === "BlockComment";

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

function nextCodeSibling(node: SyntaxNode): SyntaxNode | null {
  for (let next = node.nextSibling; next; next = next.nextSibling) {
    if (isComment(next)) continue;
    return next;
  }
  return null;
}

/** Whether a trailing annotation sits directly before a type, where it may be a TYPE_USE annotation. */
function annotationBeforeType(modifiers: SyntaxNode): boolean {
  const parent = modifiers.parent;
  if (!parent) return true;
  if (SAFE_PARENTS.has(parent.name)) return false;
  if (parent.name === "MethodDeclaration") {
    // `methodHeader` is inlined, so the return type or type parameters follow `Modifiers` directly.
    for (let child = nextCodeSibling(modifiers); child; child = child.nextSibling) {
      if (isComment(child)) continue;
      // An annotation before type parameters is a declaration annotation, not a type annotation.
      if (child.name === "TypeParameters") return false;
      // `void` is not a type, so an annotation before it is a declaration annotation.
      if (child.name === "void") return false;
      if (ANNOTATIONS.has(child.name)) continue;
      // Any other first child is the return type (or incomplete code); treat it conservatively.
      return true;
    }
    return true;
  }
  if (TYPE_PARENTS.has(parent.name)) return true;
  // Unknown parents are treated conservatively.
  return true;
}

/** The modifier and annotation items of `modifiers`, or null for malformed lists or comments between items. */
function itemsOf(doc: Text, modifiers: SyntaxNode): ModifierItem[] | null {
  if (hasError(modifiers)) return null;
  const items: ModifierItem[] = [];
  for (let child: SyntaxNode | null = modifiers.firstChild; child; child = child.nextSibling) {
    const name = child.name;
    if (isComment(child)) continue;
    if (ANNOTATIONS.has(name)) {
      items.push({ kind: "annotation", from: child.from, to: child.to, value: doc.sliceString(child.from, child.to) });
      continue;
    }
    if (name === "non") {
      let next = child.nextSibling;
      while (next && (next.name === "" || next.name === "-")) next = next.nextSibling;
      if (!next || next.name !== "sealed" || doc.sliceString(child.to, next.from) !== "-") return null;
      items.push({ kind: "keyword", from: child.from, to: next.to, value: "non-sealed" });
      child = next;
      continue;
    }
    if (KEYWORD_MODIFIERS.has(name)) {
      items.push({ kind: "keyword", from: child.from, to: child.to, value: name });
      continue;
    }
    // Anonymous punctuation from the grammar is not part of the modifier list.
    if (name === "" || name === "-") continue;
    return null;
  }
  for (let i = 0; i + 1 < items.length; i++) {
    const gap = doc.sliceString(items[i]!.to, items[i + 1]!.from);
    if (/[^\s]/.test(gap)) return null;
  }
  return items;
}

const byRank = (a: string, b: string) =>
  (MODIFIER_RANK.get(a) ?? MODIFIER_ORDER.length) - (MODIFIER_RANK.get(b) ?? MODIFIER_ORDER.length);

/** Sorts keyword slots in place, leaving annotations at their current positions. */
function sortKeywordSlots(items: readonly ModifierItem[]): string[] {
  const keywords = items
    .filter((item) => item.kind === "keyword")
    .map((item) => item.value)
    .sort(byRank);
  let index = 0;
  return items.map((item) => (item.kind === "keyword" ? keywords[index++]! : item.value));
}

function findingOf(doc: Text, modifiers: SyntaxNode, options: MissortedModifiersOptions): MissortedModifiers | null {
  const items = itemsOf(doc, modifiers);
  if (!items || items.length < 2) return null;
  const trapped = items[items.length - 1]!.kind === "annotation" && annotationBeforeType(modifiers);
  const annotationsFirst = options.requireAnnotationsFirst && !trapped;
  let expected: string[];
  if (annotationsFirst) {
    const annotations = items.filter((item) => item.kind === "annotation").map((item) => item.value);
    const keywords = items
      .filter((item) => item.kind === "keyword")
      .map((item) => item.value)
      .sort(byRank);
    expected = [...annotations, ...keywords];
  } else {
    expected = sortKeywordSlots(items);
  }
  if (expected.every((text, index) => text === items[index]!.value)) return null;
  const separators = items.slice(1).map((item, index) => doc.sliceString(items[index]!.to, item.from));
  let insert = expected[0]!;
  for (let i = 1; i < expected.length; i++) insert += separators[i - 1]! + expected[i]!;
  return {
    from: items[0]!.from,
    to: items[items.length - 1]!.to,
    expected: expected.join(" "),
    change: {
      from: items[0]!.from,
      to: items[items.length - 1]!.to,
      insert,
    },
  };
}

/** Every missorted modifier list in `state`, in document order. */
export function missortedModifiers(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  options: MissortedModifiersOptions = missortedModifiersOptions(),
): MissortedModifiers[] {
  const out: MissortedModifiers[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "Modifiers") return;
      // The rest of a long file may not be parsed yet.
      if (ref.to >= tree.length && tree.length < state.doc.length) return;
      const found = findingOf(state.doc, ref.node, options);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The reported modifier list containing `pos`. */
export function missortedModifiersAt(
  state: EditorState,
  pos: number,
  options: MissortedModifiersOptions = missortedModifiersOptions(),
): MissortedModifiers | null {
  const tree = syntaxTree(state);
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (node.name !== "Modifiers" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (node.to >= tree.length && tree.length < state.doc.length) continue;
      const found = findingOf(state.doc, node, options);
      if (found && pos >= found.from && pos <= found.to) return found;
    }
  }
  return null;
}

function apply(view: EditorView, found: MissortedModifiers) {
  if (!found.change) return;
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.from },
    userEvent: "input",
    scrollIntoView: true,
  });
}

/** The action at the caret: sort the modifier list. */
export function javaMissortedModifiersIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = missortedModifiersAt(state, state.selection.main.head);
  if (!found?.change) return [];
  const doc = state.doc;
  return [
    {
      id: INTENTION_ID,
      label: tx("Sort modifiers"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
        const current = missortedModifiersAt(view.state, view.state.selection.main.head);
        if (!current?.change || current.from !== found.from || current.to !== found.to) return;
        apply(view, current);
      },
    },
  ];
}

function fixOf(view: EditorView, found: MissortedModifiers, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Sort modifiers"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const current = missortedModifiers(view.state).find(
        (candidate) => candidate.from === found.from && candidate.to === found.to,
      );
      if (!current?.change) return;
      apply(view, current);
    },
  };
}

/** The fix for each missorted modifier list in the diagnostic range `from..to`. */
export function javaMissortedModifiersFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return missortedModifiers(state)
    .filter((found) => found.change && found.from <= to && found.to >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: MissortedModifiers): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    // As for other INFORMATION inspections, the `none` profile level maps this "info" to a hint.
    severity: "info",
    message: tx`Missorted modifiers ${found.expected}`,
    source: SOURCE,
    code: JAVA_MISSORTED_MODIFIERS_INSPECTION,
  };
}

class MissortedModifiersPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_MISSORTED_MODIFIERS_PRODUCER);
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
    setFileDiagnostics(this.path, JAVA_MISSORTED_MODIFIERS_PRODUCER, items);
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
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    const items = missortedModifiers(state, tree, missortedModifiersOptions(profile)).map((found) =>
      diagnosticOf(state.doc, found),
    );
    this.publish([...applyProfile(profile, JAVA_MISSORTED_MODIFIERS_PRODUCER, items)]);
  }
}

/** Reports Java modifier lists that are not in canonical order. */
export function missortedModifiersExtension(): Extension {
  return ViewPlugin.fromClass(MissortedModifiersPlugin);
}
