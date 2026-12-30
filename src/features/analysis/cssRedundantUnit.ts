/**
 * JetBrains' "Redundant measure unit" inspection (`CssRedundantUnit`): a zero length written with
 * its unit, such as `margin: 0px`. Alt+Enter's "Remove unit" writes `0`. Only values that mean the
 * same without the unit are reported: not custom properties, `calc()`, Sass and Less arithmetic
 * and variables, or properties such as `flex`, where a plain `0` is a number.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  CSS_REDUNDANT_UNIT_INSPECTION,
  CSS_REDUNDANT_UNIT_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const DEBOUNCE_MS = 300;
const SOURCE = "CSS";

/** Languages with style sheet code. */
const STYLE_LANGUAGES = ["css", "scss", "sass", "less", "html", "vue", "svelte"];

const ZERO_LENGTH =
  /^((?:0+(?:\.0+)?|\.0+))(?:r?(?:em|ex|ch|cap|ic|lh)|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max)|px|cm|mm|q|in|pc|pt)$/i;

/**
 * Properties where `0` isn't the length `0px`: a flex factor in `flex`, a number in `line-height`, `tab-size` and
 * the border images (it doesn't animate to a length), nothing valid in `overflow-clip-margin`. The descriptors
 * `initial-value` and `result` (of `@function`) give their value to other declarations. The Less grammar leaves
 * the `-` of `-webkit-flex` out of the name.
 */
const NEEDS_UNIT =
  /^-?(?:(?:webkit|moz|ms|o)-)?(?:flex|line-height|tab-size|(?:border-image|mask-border|mask-box-image)(?:-.+)?|overflow-clip-margin|initial-value|result)$/i;

/** Functions that read `0` as a length. In math functions it is a number; others may be Sass or Less ones. */
const LENGTH_FUNCTIONS = new Set([
  "translate",
  "translatex",
  "translatey",
  "translatez",
  "translate3d",
  "perspective",
  "minmax",
  "fit-content",
  "repeat",
  "blur",
  "drop-shadow",
  "inset",
  "circle",
  "ellipse",
  "polygon",
  "rect",
  "xywh",
  "linear-gradient",
  "radial-gradient",
  "repeating-linear-gradient",
  "repeating-radial-gradient",
]);

export interface RedundantUnitFinding {
  /** The whole number: `0px`. */
  from: number;
  to: number;
  /** Where its unit starts. */
  unit: number;
}

/** The declaration whose value has `number` as an item, directly or in functions that take lengths. */
function declarationOf(state: EditorState, number: SyntaxNode, own: ReadonlySet<string>): SyntaxNode | null {
  let node = number.parent;
  while (node?.name === "ArgList" && node.parent?.name === "CallExpression") {
    const callee = node.parent.firstChild!;
    const name = state.sliceDoc(callee.from, callee.to).toLowerCase();
    if (!LENGTH_FUNCTIONS.has(name) || own.has(name)) return null;
    node = node.parent.parent;
  }
  return node?.name === "Declaration" ? node : null;
}

/** Whether `declaration` sets a CSS property, not a variable, a Less map's key or a CSS Modules export. */
function setsProperty(state: EditorState, declaration: SyntaxNode, read: ReadonlySet<string>): boolean {
  const node = declaration.firstChild;
  if (node?.name !== "PropertyName") return false;
  const name = state.sliceDoc(node.from, node.to);
  if (NEEDS_UNIT.test(name) || read.has(name)) return false;
  // PostCSS variables: the CSS grammar leaves the `$` out of the name.
  if (/[$@]/.test(state.sliceDoc(Math.max(0, node.from - 1), node.from))) return false;
  const block = declaration.parent;
  if (block?.name === "Styles") return true;
  const owner = block?.name === "Block" ? block.parent : null;
  if (!block || !owner || owner.name === "DetachedRuleSet" || owner.name === "Declaration") return false;
  const header = state.sliceDoc(owner.from, block.from);
  // A block after `(` or `,` is an argument in Less: `each({ a: 0px }, …)`.
  return !/^:(?:export|import)\b|[(,]\s*$/.test(header);
}

const namesIn = (text: string, pattern: RegExp) => new Set(Array.from(text.matchAll(pattern), (m) => m[1]!));

/** Zero lengths with a unit in the style sheet code of `state`, in source order. */
export function redundantUnitFindings(state: EditorState, language: string): RedundantUnitFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const text = state.doc.toString();
  /** Functions of the file itself, which may have the name of a CSS one. */
  const own = namesIn(text.toLowerCase(), /@function\s+([\w-]+)/g);
  /** Properties whose value Less code reads: `$width`, `.mixin[width]`. */
  const read = namesIn(language === "less" ? text : "", /[$[]\$?([\w-]+)/g);
  const findings: RedundantUnitFinding[] = [];
  const enter = ({ name, from, to, node }: SyntaxNodeRef) => {
    if (name === "AttributeValue") {
      // The tree of a `style` attribute is an overlay, which iterating the tree leaves out.
      let styles: SyntaxNode | null = tree.resolveInner(from + 1, 1);
      while (styles && styles.name !== "Styles") styles = styles.parent;
      styles?.cursor().iterate(enter);
      return;
    }
    if (name !== "NumberLiteral") return;
    const number = ZERO_LENGTH.exec(state.sliceDoc(from, to))?.[1];
    // Glued to something else, such as `#{$x}` or the `\9` of old browser hacks, it's not a number of its own.
    if (!number || !/[\s:(,]/.test(state.sliceDoc(from - 1, from))) return;
    if (!/^(?:[\s;,)}!"']|$)/.test(state.sliceDoc(to, to + 1))) return;
    const declaration = declarationOf(state, node, own);
    if (declaration && setsProperty(state, declaration, read)) findings.push({ from, to, unit: from + number.length });
  };
  tree.iterate({ enter });
  return findings;
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[CSS_REDUNDANT_UNIT_INSPECTION]?.enabled ?? enabledByDefault(CSS_REDUNDANT_UNIT_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: RedundantUnitFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();

/** Reports zero lengths with a unit as local diagnostics, with Remove unit as quick fix. */
export function cssRedundantUnitExtension(ctx: EditorDocContext): Extension {
  if (!STYLE_LANGUAGES.includes(ctx.language) || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, CSS_REDUNDANT_UNIT_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      setFileDiagnostics(ctx.path, CSS_REDUNDANT_UNIT_PRODUCER, []);
    };

    const run = () => {
      if (destroyed) return;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      const findings = isOn(profile) ? redundantUnitFindings(view.state, ctx.language) : [];
      if (!findings.length) {
        clear();
        return;
      }
      const diagnostics: Diagnostic[] = findings.map((finding) => ({
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Redundant measure unit`,
        source: SOURCE,
        code: CSS_REDUNDANT_UNIT_INSPECTION,
      }));
      latestFindings.set(view, { doc, findings });
      setFileDiagnostics(ctx.path, CSS_REDUNDANT_UNIT_PRODUCER, [
        ...applyProfile(profile, CSS_REDUNDANT_UNIT_PRODUCER, diagnostics),
      ]);
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      latestFindings.delete(view);
      timer = setTimeout(run, delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    run();

    return {
      update: (update) => {
        // A large file is parsed in steps after it opens.
        if (update.docChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) schedule();
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        offProfile();
        latestFindings.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === CSS_REDUNDANT_UNIT_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    const current = latestFindings.get(view);
    if (view.state.readOnly || current?.doc !== view.state.doc) return [];
    const { doc, findings } = current;
    return findings
      .filter((finding) => from <= finding.to && to >= finding.from && reports(doc, finding.from))
      .map((finding) => ({
        id: `css.redundantUnit:${finding.from}`,
        label: tx`Remove unit`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc || !isOn(inspectionProfile())) return;
          view.dispatch({ changes: { from: finding.unit, to: finding.to }, userEvent: "input" });
        },
      }));
  };

  return [
    plugin,
    quickFixProviders.of(fixes),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
