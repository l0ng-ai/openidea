/** What the inspections of regular expression literals share: finding the literals, reporting problems and offering the fix. */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { NodeProp, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { enabledByDefault, inspectionProfile, subscribeInspectionProfile } from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { parsedTo } from "./conditional";

const INSPECT_DELAY = 300;

export interface RegExpProblem {
  from: number;
  to: number;
}

interface RegExpInspection<P extends RegExpProblem> {
  inspection: string;
  producer: string;
  /** The problems in `source`, a literal's text between its slashes. */
  find: (source: string, flags: string) => P[];
  /** The message for a problem whose code is `text`. */
  message: (text: string, found: P) => string;
  fix?: {
    id: string;
    label: (text: string, found: P) => string;
    /** What the fix deletes. */
    removed: (found: P) => RegExpProblem;
    /** What it puts there instead. */
    inserted?: (found: P) => string;
  };
}

/** The offset after the class that opens at `open`, or -1 when it doesn't end. */
export function classEnd(source: string, open: number, nested: boolean): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") i++;
    else if (char === "[" && (nested || i === open)) depth++;
    else if (char === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

export function regExpInspection<P extends RegExpProblem>(options: RegExpInspection<P>) {
  const { inspection, producer, fix } = options;

  /** On by default; a profile can turn it off. */
  const isOn = () => inspectionProfile()[inspection]?.enabled ?? enabledByDefault(inspection);

  /** The problems of the regular expression literal at `from`..`to`. */
  function problemsOf(doc: Text, from: number, to: number): P[] {
    const literal = /^\/(.+)\/(\w*)$/.exec(doc.sliceString(from, to));
    if (!literal) return [];
    return options.find(literal[1]!, literal[2]!).map((found) => ({
      ...found,
      from: from + 1 + found.from,
      to: from + 1 + found.to,
    }));
  }

  /** Visits `tree` and the expressions a mixed parser (Svelte) mounted on top of it. */
  function collect(tree: Tree, offset: number, doc: Text, parsed: number, out: P[]): void {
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
        out.push(...problemsOf(doc, from, to));
      },
    });
  }

  /** Every problem in the regular expression literals of `state`, in document order. */
  function problems(state: EditorState, tree: Tree = syntaxTree(state)): P[] {
    const out: P[] = [];
    collect(tree, 0, state.doc, tree.length, out);
    return out.sort((a, b) => a.from - b.from);
  }

  /** The problem at exactly `from`..`to`, or for a caret the innermost one around it, the one after it if two touch it. */
  function problemAt(state: EditorState, from: number, to: number): P | null {
    const tree = syntaxTree(state);
    for (const side of [1, -1] as const) {
      const node = tree.resolveInner(from, side);
      if (node.name !== "RegExp" || !parsedTo(state, node.to)) continue;
      const [found] = problemsOf(state.doc, node.from, node.to)
        .filter((problem) =>
          from === to ? problem.from <= from && problem.to >= to : problem.from === from && problem.to === to,
        )
        .sort((a, b) => a.to - a.from - (b.to - b.from) || b.from - a.from);
      if (found) return found;
    }
    return null;
  }

  function fixOf(
    view: EditorView,
    { id, label, removed, inserted }: NonNullable<typeof fix>,
    found: P,
    doc: Text,
  ): ContributedIntention {
    return {
      id,
      label: label(doc.sliceString(found.from, found.to), found),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup was open.
        if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
        const { from, to } = removed(found);
        view.dispatch({
          changes: { from, to, insert: inserted?.(found) },
          selection: { anchor: from },
          userEvent: inserted ? "input" : "delete",
          scrollIntoView: true,
        });
      },
    };
  }

  /** The fix for the problem reported at `from`..`to`. */
  function fixes(view: EditorView, from: number, to: number): ContributedIntention[] {
    const { state } = view;
    if (!fix || state.readOnly || docOf(view)?.readOnly || !isOn()) return [];
    const found = problemAt(state, from, to);
    return found ? [fixOf(view, fix, found, state.doc)] : [];
  }

  /** The fix for the problem at the caret. */
  function intentions(view: EditorView): ContributedIntention[] {
    const { main } = view.state.selection;
    return main.empty ? fixes(view, main.head, main.head) : [];
  }

  class RegExpInspectionPlugin {
    private schedule = debounce(() => this.run(), INSPECT_DELAY);
    private path: string | null;
    private offProfile: () => void;
    private release: (() => void) | undefined;

    constructor(private view: EditorView) {
      this.path = docOf(view)?.path ?? null;
      if (this.path) this.release = holdFileDiagnostics(this.path, producer);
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
      setFileDiagnostics(this.path, producer, items);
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
        problems(state, tree).map((found) => ({
          range: offsetsToRange(state.doc, found.from, found.to),
          severity: "warning",
          message: options.message(state.sliceDoc(found.from, found.to), found),
          source: "RegExp",
          code: inspection,
        })),
      );
    }
  }

  return { problems, fixes, intentions, extension: (): Extension => ViewPlugin.fromClass(RegExpInspectionPlugin) };
}
