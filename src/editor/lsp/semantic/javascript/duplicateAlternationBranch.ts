/**
 * IntelliJ's RegExpDuplicateAlternationBranch inspection and quick fix for regular expression
 * literals: in `/alpha|bravo|alpha/` the second `alpha` is reported as "Duplicate branch in
 * alternation", with the quick fix "Remove duplicate branch".
 *
 * Only a repeated branch is reported, not the first one: removing the first could change which
 * branch wins (`a|ab|a`). A branch with a capturing group is left alone, since removing it would
 * renumber the groups after it.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { NodeProp, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  REGEXP_DUPLICATE_BRANCH_INSPECTION,
  REGEXP_DUPLICATE_BRANCH_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { parsedTo } from "./conditional";

const INSPECT_DELAY = 300;
/** What follows the `(` of a group that doesn't capture, up to its first branch. */
const GROUP_PREFIX = /\?(?:[=!]|<[=!]|[ims]*(?:-[ims]*)?:)/y;
const GROUP_NAME = /\?<[^>=!][^>]*>/y;

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[REGEXP_DUPLICATE_BRANCH_INSPECTION]?.enabled ??
  enabledByDefault(REGEXP_DUPLICATE_BRANCH_INSPECTION);

export interface DuplicateBranch {
  from: number;
  to: number;
}

interface Alternation {
  /** The texts of the branches so far. */
  seen: Set<string>;
  /** Where the current branch starts. */
  from: number;
  /** Whether a capturing group is in the current branch, and in any branch. */
  branchCaptures: boolean;
  captures: boolean;
}

/** The offset after the class that opens at `open`, or -1 when it doesn't end. */
function classEnd(source: string, open: number, nested: boolean): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") i++;
    else if (char === "[" && (nested || i === open)) depth++;
    else if (char === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

/** The branches of `source` (a literal's text between its slashes) that repeat an earlier one of their alternation. */
export function duplicateBranches(source: string, flags = ""): DuplicateBranch[] {
  if (!source.includes("|")) return [];
  const out: DuplicateBranch[] = [];
  const open: Alternation[] = [];
  const alternation = (from: number): Alternation => ({
    seen: new Set(),
    from,
    branchCaptures: false,
    captures: false,
  });
  let current = alternation(0);
  const endBranch = (to: number) => {
    const text = source.slice(current.from, to);
    // An empty branch makes the alternation optional; IDEA doesn't compare those either.
    if (text && !current.branchCaptures && current.seen.has(text)) out.push({ from: current.from, to });
    current.seen.add(text);
  };
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "\\") i += 2;
    else if (char === "[") {
      // Classes nest with the `v` flag only.
      i = classEnd(source, i, flags.includes("v"));
      if (i < 0) return [];
    } else if (char === "(") {
      i++;
      let captures = source[i] !== "?";
      if (!captures) {
        GROUP_PREFIX.lastIndex = GROUP_NAME.lastIndex = i;
        captures = GROUP_NAME.test(source);
        if (!captures && !GROUP_PREFIX.test(source)) return [];
        i = captures ? GROUP_NAME.lastIndex : GROUP_PREFIX.lastIndex;
      }
      if (captures) current.branchCaptures = current.captures = true;
      open.push(current);
      current = alternation(i);
    } else if (char === ")") {
      endBranch(i);
      const outer = open.pop();
      if (!outer) return [];
      // A capturing group inside this one belongs to the outer branch as well.
      if (current.captures) outer.branchCaptures = outer.captures = true;
      current = outer;
      i++;
    } else if (char === "|") {
      endBranch(i);
      current.from = ++i;
      current.branchCaptures = false;
    } else i++;
  }
  if (open.length) return [];
  endBranch(source.length);
  return out.sort((a, b) => a.from - b.from);
}

/** The repeated branches of the regular expression literal at `from`..`to`. */
function branchesOf(doc: Text, from: number, to: number): DuplicateBranch[] {
  const literal = /^\/(.+)\/(\w*)$/.exec(doc.sliceString(from, to));
  if (!literal) return [];
  return duplicateBranches(literal[1]!, literal[2]).map((branch) => ({
    from: from + 1 + branch.from,
    to: from + 1 + branch.to,
  }));
}

/** Visits `tree` and the expressions a mixed parser (Svelte) mounted on top of it. */
function collect(tree: Tree, offset: number, doc: Text, parsed: number, out: DuplicateBranch[]): void {
  tree.iterate({
    enter(ref) {
      // Overlaid trees (Svelte's `{…}`) are not visited by `iterate`, so recurse into their mounts.
      if (ref.tree) {
        const mounted = ref.node.prop(NodeProp.mounted);
        const start = mounted?.overlay?.[0];
        if (mounted && start) collect(mounted.tree, offset + ref.from + start.from, doc, parsed, out);
      }
      if (ref.name !== "RegExp") return;
      const from = offset + ref.from;
      const to = offset + ref.to;
      // The rest of a long file may not be parsed yet.
      if (to >= parsed && parsed < doc.length) return;
      out.push(...branchesOf(doc, from, to));
    },
  });
}

/** Every repeated branch in the regular expression literals of `state`, in document order. */
export function duplicateAlternationBranches(state: EditorState, tree: Tree = syntaxTree(state)): DuplicateBranch[] {
  const out: DuplicateBranch[] = [];
  collect(tree, 0, state.doc, tree.length, out);
  return out.sort((a, b) => a.from - b.from);
}

/** The innermost repeated branch that contains `from`..`to`. */
function duplicateBranchAt(state: EditorState, from: number, to: number): DuplicateBranch | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    const node = tree.resolveInner(from, side);
    if (node.name !== "RegExp" || !parsedTo(state, node.to)) continue;
    const [found] = branchesOf(state.doc, node.from, node.to)
      .filter((branch) => branch.from <= from && branch.to >= to)
      .sort((a, b) => a.to - a.from - (b.to - b.from));
    if (found) return found;
  }
  return null;
}

function fixOf(view: EditorView, found: DuplicateBranch, doc: Text): ContributedIntention {
  return {
    id: "javascript.removeDuplicateBranch",
    label: tx("Remove duplicate branch"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      // With the `|` in front of it: a repeated branch is never the first one.
      const from = found.from - 1;
      view.dispatch({
        changes: { from, to: found.to },
        selection: { anchor: from },
        userEvent: "delete",
        scrollIntoView: true,
      });
    },
  };
}

/** The fix for the repeated branch that a problem at `from`..`to` is about. */
export function duplicateAlternationBranchFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !isOn()) return [];
  const found = duplicateBranchAt(state, from, to);
  return found ? [fixOf(view, found, state.doc)] : [];
}

/** The action at the caret: remove the repeated branch it is in. */
export function duplicateAlternationBranchIntentions(view: EditorView): ContributedIntention[] {
  const { main } = view.state.selection;
  return main.empty ? duplicateAlternationBranchFixes(view, main.head, main.head) : [];
}

class DuplicateAlternationBranchPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, REGEXP_DUPLICATE_BRANCH_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    // The tree also changes when the language loads or a long parse goes on after the file opened.
    if (u.docChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, REGEXP_DUPLICATE_BRANCH_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc) return;
    if (isLibrarySource(doc) || !isOn()) {
      this.publish([]);
      return;
    }
    const { state } = this.view;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(
      duplicateAlternationBranches(state, tree).map((found) => ({
        range: offsetsToRange(state.doc, found.from, found.to),
        severity: "warning",
        message: tx("Duplicate branch in alternation"),
        source: "RegExp",
        code: REGEXP_DUPLICATE_BRANCH_INSPECTION,
      })),
    );
  }
}

/** Reports the repeated `alpha` of `/alpha|bravo|alpha/` in JavaScript-family files. */
export function duplicateAlternationBranchExtension(): Extension {
  return ViewPlugin.fromClass(DuplicateAlternationBranchPlugin);
}
