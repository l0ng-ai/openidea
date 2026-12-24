/** Convert color to hex / rgb() / hsl() (⌥↵ on a color in style sheet code). */
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { CONVERSIONS, convertColor, cssColor, findColors, type ColorMatch } from "./colors";
import { isColorName, MAX_LINE, rgbaOf } from "./gutter";

const LABELS = {
  hex: "Convert color to hex",
  rgb: "Convert color to rgb()",
  hsl: "Convert color to hsl()",
} as const;

/** Names the page's color scheme or the system decides (`CanvasText`): here they'd read as the IDE's own colors. */
const SYSTEM_COLOR =
  /text$|^(?:accent|active|app|background|button|canvas|field|highlight|inactive|info|mark|menu|scrollbar|selecteditem|threed|window)/i;
/** Properties whose words are names of other things (`font-family: Snow`, `grid-area: tan`). */
const NOT_COLOR_PROPERTY =
  /^(?:-\w+-)?(?:animation|appearance|container|counter|font|grid|page|transition|view-transition|will-change)/i;

/** Whether the color name at `from..to` of `line` is a value that says one fixed color. */
function isFixedColorName(line: string, { from, to, text }: ColorMatch): boolean {
  const property = /([\w$@-]+)\s*:[^:]*$/.exec(line.slice(0, from))?.[1] ?? "";
  // A Sass map's key can be a color name too: `(red: #f00, blue: #00f)`.
  return !SYSTEM_COLOR.test(text) && !NOT_COLOR_PROPERTY.test(property) && !/^\s*:/.test(line.slice(to));
}

/** Whether the CSS, Sass or Less syntax has a value at `pos`, not an id selector, a string, a `url()` or a comment. */
function isValue(state: EditorState, pos: number, before: string): boolean {
  const node = syntaxTree(state).resolveInner(pos, 1);
  const parents = new Set<string>();
  for (let n = node.parent; n; n = n.parent) parents.add(n.name);
  // `my-rgb(…)` and `t.rgb(…)` are other functions; Less reads the mixin call `#add();` as a charset.
  if (node.from === pos && !parents.has("NamespacedValue") && !parents.has("CharsetStatement")) {
    // Less reads a rule's `#add` as a color inside an error.
    if (node.name === "ColorLiteral" && !node.parent?.type.isError) return true;
    if (node.name === "ValueName" || node.name === "Callee") return true;
  }
  // The Sass syntax reads some map entries (`(primary: #fff)`) as selectors or errors.
  return (
    /[\w"'-]\s*:\s*$/.test(before) &&
    (parents.has("StyleSheet") || parents.has("Styles")) &&
    !/Comment|String|ParenthesizedContent/.test(node.name)
  );
}

export function convertColorIntentions(view: EditorView, language: string): ContributedIntention[] {
  const { state } = view;
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  if (state.readOnly || line.length > MAX_LINE) return [];
  const col = head - line.from;
  const color = findColors(line.text, language, isColorName).find((c) => c.from <= col && col <= c.to);
  if (!color || color.format === "function") return [];
  if (color.format === "name" && !isFixedColorName(line.text, color)) return [];
  if (!isValue(state, line.from + color.from, line.text.slice(0, color.from))) return [];
  const rgba = rgbaOf(cssColor(color));
  if (!rgba) return [];
  return CONVERSIONS.filter((to) => to !== color.format).map((to) => ({
    id: `convertColor.${to}`,
    label: tx(LABELS[to]),
    run: () => replace(view, state, line.from, color, convertColor(rgba, to, color)),
  }));
}

function replace(view: EditorView, state: EditorState, lineFrom: number, color: ColorMatch, insert: string) {
  if (view.state.doc !== state.doc || view.state.readOnly) return;
  view.dispatch({
    changes: { from: lineFrom + color.from, to: lineFrom + color.to, insert },
    userEvent: "input.color",
    annotations: isolateHistory.of("full"),
  });
}
