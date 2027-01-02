/** Replace with shorthand (⌥↵ on one of `padding-top`, `padding-right`, … in style sheet code). */
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, registerEditorContribution, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { SHORTHAND_OF, shorthandValue } from "./shorthands";

/** Whether the block's names are not properties: Sass `margin: { top: … }`, a Less map, CSS Modules' `:export`. */
function namesOther(state: EditorState, block: SyntaxNode): boolean {
  const owner = block.parent;
  return (
    owner?.name === "Declaration" ||
    owner?.name === "DetachedRuleSet" ||
    (!!owner && /^:(?:export|import)\b/.test(state.sliceDoc(owner.from, owner.from + 10)))
  );
}

/** The declaration of a rule or a `style` attribute at `pos`. */
function declarationAt(state: EditorState, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (node && node.name !== "Declaration") node = node.parent;
    const parent = node?.parent;
    if (parent?.name === "Block" && !namesOther(state, parent)) return node;
    // The new value may have spaces, which would end an unquoted attribute.
    if (parent?.name === "Styles" && state.sliceDoc(parent.from - 1, parent.from) !== "=") return node;
  }
  return null;
}

/** What follows a whole declaration, after spaces and comments. */
const END = /^(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n]*)*(?:[;}"'`]|$)/;
/** The same in indented Sass, where the line ends it. */
const INDENTED_END = /^[^\S\r\n]*(?:[;\r\n]|\/[/*]|$)/;

function read(state: EditorState, { from, to }: SyntaxNode) {
  const text = state.sliceDoc(from, to);
  const [, name, colon, value, important = ""] =
    /^([\w-]+)(\s*:\s*)(.*?)(\s*!\s*important)?$/is.exec(text.trimEnd()) ?? [];
  return name && colon && value ? { from, to, name: name.toLowerCase(), colon, value, important } : null;
}

/** The declarations around the one at `pos` that set every property of a shorthand, and that shorthand. */
function replacement(state: EditorState, pos: number) {
  const node = declarationAt(state, pos);
  const shorthand = node && SHORTHAND_OF.get(read(state, node)?.name ?? "");
  if (!shorthand) return null;
  const parent = node.parent!;
  // Indented Sass has no braces.
  const indented = parent.name === "Block" && parent.firstChild?.name !== "{";
  const siblings = parent.getChildren("Declaration");
  const isMember = (n: SyntaxNode | undefined) => n && SHORTHAND_OF.get(read(state, n)?.name ?? "") === shorthand;
  // Anything else in between (another property, a mixin, a comment) ends the run, so that nothing changes order.
  const adjoin = (a: SyntaxNode, b: SyntaxNode) =>
    (indented ? /^\s*;?\s*$/ : /^\s*;\s*$/).test(state.sliceDoc(a.to, b.from));
  let first = siblings.findIndex((n) => n.from === node.from);
  let last = first;
  while (isMember(siblings[first - 1]) && adjoin(siblings[first - 1]!, siblings[first]!)) first--;
  while (isMember(siblings[last + 1]) && adjoin(siblings[last]!, siblings[last + 1]!)) last++;
  const run = siblings.slice(first, last + 1).map((n) => read(state, n)!);
  const { from, colon, important } = run[0]!;
  const { to } = run.at(-1)!;
  const values = new Map(run.map((d) => [d.name, d.value]));
  // A property set twice may be a fallback for older browsers.
  if (values.size !== run.length || run.some((d) => !d.important !== !important)) return null;
  // `*margin-top` is a hack for old browsers.
  if (state.sliceDoc(from - 1, from) === "*") return null;
  // The syntax tree leaves out a placeholder that ends the value: `${x}` in CSS-in-JS, `{{ x }}` in templates.
  if (!(indented ? INDENTED_END : END).test(state.sliceDoc(to, to + 500))) return null;
  const value = shorthandValue(shorthand, values);
  return value === null ? null : { from, to, shorthand, insert: shorthand + colon + value + important };
}

export function replaceWithShorthandIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const found = state.readOnly ? null : replacement(state, state.selection.main.head);
  if (!found) return [];
  const { from, to, insert } = found;
  return [
    {
      id: "replaceWithShorthand",
      label: tx`Replace with shorthand '${found.shorthand}'`,
      run: () => {
        if (view.state.doc !== state.doc || view.state.readOnly) return;
        view.dispatch({
          changes: { from, to, insert },
          userEvent: "input.shorthand",
          annotations: isolateHistory.of("full"),
        });
      },
    },
  ];
}

export function activate(): () => void {
  return registerEditorContribution({
    id: "cssShorthand",
    // The syntax tree tells style sheet code apart in every language that embeds it.
    extensions: () => intentionProviders.of(replaceWithShorthandIntentions),
  });
}
