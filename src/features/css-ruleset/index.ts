/** Introduce ruleset (⌥↵ on declarations of a rule): moves them to a new rule with the same selector. */
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { Text, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, registerEditorContribution, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { overlap } from "./overlap";

/** A declaration, nested rule, at-rule or comment of a rule, with its `;` and the comment that ends its line. */
interface Item {
  from: number;
  to: number;
  node: SyntaxNode;
  /** Ends in a `//` comment, so a line break has to follow. */
  open: boolean;
}

interface Rule {
  node: SyntaxNode;
  /** The selector, up to the block. */
  head: string;
  /** Indented Sass has no braces. */
  braces: boolean;
  /** Where the content starts and ends, without the braces. */
  from: number;
  to: number;
  items: Item[];
}

const isComment = (node: SyntaxNode) => node.name === "Comment" || node.name === "LineComment";

/** The rule whose own block holds `from`–`to`. */
function ruleAt(state: EditorState, from: number, to: number, side: 1 | -1): Rule | null {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, side); node; node = node.parent) {
    const { parent } = node;
    if (node.name !== "Block" || !parent) continue;
    const braces = node.firstChild?.name === "{";
    if (braces ? from <= node.from || to >= node.to : from < node.from || to > node.to) continue;
    if (parent.name === "RuleSet") return readRule(state, parent, node, braces);
    // `font: { family: … }` is one declaration of the rule around it.
    if (parent.name !== "Declaration") return null;
  }
  return null;
}

/** Whether a line can't be added after the rule in the file that embeds its style sheet, such as in a quoted string. */
function withinHostLine({ doc }: EditorState, node: SyntaxNode): boolean {
  let root = node;
  while (root.parent && root.name !== "StyleSheet" && root.name !== "Styles") root = root.parent;
  if (!root.parent) return false;
  const line = doc.lineAt(node.from);
  const above = line.number > 1 ? doc.line(line.number - 1).text : "";
  return doc.sliceString(line.from, node.from).trim() !== "" || above.endsWith("\\");
}

/** Whether a placeholder of a template, such as `${…}` or `{{ … }}`, stands before the rule: it may be part of the selector. */
function afterPlaceholder({ doc }: EditorState, { from, parent, prevSibling }: SyntaxNode): boolean {
  if (prevSibling) return prevSibling.type.isError || !/^[\s;]*$/.test(doc.sliceString(prevSibling.to, from));
  return parent?.name !== "Block" && /(?:[},]|[%?]>)\s*$/.test(doc.sliceString(Math.max(0, from - 200), from));
}

/** Null when a part of the rule isn't understood, such as the placeholders of a template. */
function readRule(state: EditorState, node: SyntaxNode, block: SyntaxNode, braces: boolean): Rule | null {
  const { doc } = state;
  // A second definition of a Less mixin would run the calls in the first once more.
  if (node.getChild("(") || (braces && block.lastChild?.name !== "}")) return null;
  let broken = false;
  node.cursor().iterate((n) => {
    if (n.type.isError) broken = true;
    return !broken;
  });
  if (broken) return null;
  if (withinHostLine(state, node) || afterPlaceholder(state, node)) return null;

  const items: Item[] = [];
  let end = braces ? block.from + 1 : block.from;
  const from = end;
  for (let child = block.firstChild; child; child = child.nextSibling) {
    if (child.name === "{") continue;
    const space = doc.sliceString(end, child.from);
    if (space.trim()) return null;
    if (child.name === "}") break;
    // Nodes of indented Sass include the line break.
    end = child.from + doc.sliceString(child.from, child.to).trimEnd().length;
    const last = items.at(-1);
    if (last && (child.name === ";" || (isComment(child) && !space.includes("\n")))) {
      last.to = end;
      last.open = child.name === "LineComment";
    } else items.push({ from: child.from, to: end, node: child, open: child.name === "LineComment" });
  }
  return {
    node,
    head: doc.sliceString(node.from, block.from).trimEnd(),
    braces,
    from,
    to: braces ? block.to - 1 : end,
    items,
  };
}

/** The Sass or Less variable that `node` declares. */
function variable({ doc }: EditorState, node: SyntaxNode): string | null {
  const name = node.firstChild;
  const declares = node.name === "Declaration" || node.name === "DetachedRuleSet";
  return declares && (name?.name === "SassVariableName" || name?.name === "AtKeyword")
    ? plain(doc.sliceString(name.from, name.to))
    : null;
}

/** Sass takes `_` and `-` for the same; Less writes `@{x}` in strings. */
const plain = (name: string) => (name.startsWith("$") ? name.replaceAll("_", "-") : name.replace("{", ""));

/** What the code of some items gives to, and takes from, the rest of their rule. */
function scope(state: EditorState, items: Item[]) {
  const declared = new Set<string>();
  const used = new Set<string>();
  const properties = new Set<string>();
  const propertiesUsed = new Set<string>();
  // Calls of Less mixins, which read the variables of the rule and add their own and their properties to it.
  let calls = false;
  // Whether a call may matter to the items: they use a variable or a property, or are rules that can be called.
  let callable = false;
  let indirect = false;
  let merges = false;
  for (const item of items) {
    const text = state.doc.sliceString(item.from, item.to);
    for (const [name] of text.matchAll(/\$[\w\u0080-\uffff-]+|@\{?[\w-]+/g)) used.add(plain(name));
    for (const [, name] of text.matchAll(/\$\{([\w-]+)\}/g)) propertiesUsed.add(name!);
    callable ||= item.node.name === "RuleSet" || /[$@]/.test(text);
    indirect ||= /[$@]@/.test(text);
    // Less joins the `transform+: …` of one rule.
    merges ||= /^[\w-]+\+_?\s*:/.test(text);
    calls ||= item.node.name === "CallExpression";
    if (item.node.name === "Declaration") properties.add(/^[\w-]*/.exec(text)![0]);
    item.node.cursor().iterate((n) => {
      const name = variable(state, n.node);
      if (name) declared.add(name);
      calls ||= n.name === "Inclusion";
      if (n.name === "PropertyVariable") propertiesUsed.add(state.doc.sliceString(n.from + 1, n.to));
    });
  }
  return { declared, used, properties, propertiesUsed, calls, callable, indirect, merges };
}

/** Whether an item gives the rest of the rule more than can be seen: mixins, imports, a variable of the whole file. */
function isOpaque({ node }: Item): boolean {
  let found = node.name === "RuleSet" && node.getChild("(") !== null;
  node.cursor().iterate((n) => {
    found ||= n.name === "MixinStatement" || n.name === "ImportStatement" || n.name === "Global";
  });
  return found;
}

/** Whether `a` and `b` have to stay in one rule because of what `a` gives. */
function bound(a: ReturnType<typeof scope>, b: ReturnType<typeof scope>): boolean {
  const meet = (x: Set<string>, y: Set<string>) => [...x].some((name) => y.has(name));
  return (
    meet(a.declared, b.used) ||
    meet(a.properties, b.propertiesUsed) ||
    (a.declared.size > 0 && b.indirect) ||
    (a.calls && b.callable) ||
    (a.merges && b.merges)
  );
}

/** Whether each selector of a nested rule is more specific than the rule around it. */
function addsSpecificity(state: EditorState, { from, node }: Item): boolean {
  let leaves = false;
  node.cursor().iterate((n) => {
    leaves ||= n.name === "RootStatement";
  });
  if (leaves) return false;
  const selector = state.doc.sliceString(from, node.getChild("Block")?.from).replace(/\/\*[^]*?\*\/|\/\/.*/g, "");
  // `&-suffix` names another class, and `when` is a condition of Less.
  if (/&[\w-]|[#@]\{|:where\(|\bwhen\b/.test(selector)) return false;
  return selector
    .split(",")
    .every((part) => /&[^]*&/.test(part) || /[^\s&*>+~()]/.test(part.replace(/:(?:is|not|has)\(/g, "")));
}

/** Whether the result may depend on which of the two comes first. */
function ordered(state: EditorState, a: Item, b: Item): boolean {
  const kinds = [a, b].map((item) => {
    if (isComment(item.node) || item.node.name === "ExtendStatement" || variable(state, item.node)) return "none";
    if (item.node.name === "Declaration") return "declaration";
    return item.node.name === "RuleSet" && addsSpecificity(state, item) ? "rule" : "unknown";
  });
  if (kinds.includes("none")) return false;
  if (kinds.includes("unknown")) return true;
  if (kinds[0] !== kinds[1]) return false;
  if (kinds[0] === "rule") return true;
  const [x, y] = [a, b].map((item) => /^[\w-]+(?=\s*:)/.exec(state.doc.sliceString(item.from, item.to))?.[0]);
  return !x || !y || overlap(x, y);
}

const lineBreaks = (text: string) => text.split("\n").length;

function introduced(state: EditorState) {
  const { doc } = state;
  const { main } = state.selection;
  let { from, to } = main;
  if (!main.empty) {
    const text = doc.sliceString(from, to);
    from += text.length - text.trimStart().length;
    to -= text.length - text.trimEnd().length;
    if (from >= to) return null;
  }
  const caret = main.empty;
  const rule = ruleAt(state, from, to, 1) ?? (caret ? ruleAt(state, from, to, -1) : null);
  if (!rule) return null;
  const { items } = rule;
  // With the caret between two declarations, the one after it.
  const start = caret
    ? items.findLastIndex((item) => item.from <= from && from <= item.to)
    : items.findIndex((item) => from < item.to && item.from < to);
  const stop = caret ? start : items.findLastIndex((item) => from < item.to && item.from < to);
  if (start < 0) return null;
  const before = items.slice(0, start);
  const moved = items.slice(start, stop + 1);
  const after = items.slice(stop + 1);
  const rest = [...before, ...after];
  if (!moved.some((item) => item.node.name === "Declaration") || rest.every((item) => isComment(item.node)))
    return null;
  if (items.some(isOpaque)) return null;
  const [here, there] = [scope(state, moved), scope(state, rest)];
  if (bound(here, there) || bound(there, here)) return null;

  // The new rule follows this one, or precedes it when a declaration that stays has to win.
  const clash = (stay: Item[]) => stay.some((a) => moved.some((b) => ordered(state, a, b)));
  const follows = !clash(after);
  if (!follows && clash(before)) return null;

  const line = doc.lineAt(rule.node.from);
  const indent = /^\s*/.exec(line.text)![0].slice(0, rule.node.from - line.from);
  const [first, last] = [moved[0]!, moved.at(-1)!];
  const cutFrom = before.at(-1)?.to ?? rule.from;
  const cutTo = after[0]?.from ?? rule.to;
  const gapBefore = doc.sliceString(cutFrom, first.from);
  const gapAfter = doc.sliceString(last.to, cutTo);
  const close = (item: Item, space: string) => (item.open && !space.includes("\n") ? "\n" + indent : space);

  let gap = lineBreaks(gapAfter) > lineBreaks(gapBefore) ? gapAfter : gapBefore;
  if (!before.length) gap = gapBefore;
  else if (!after.length) gap = close(before.at(-1)!, gapAfter);

  const lead = gapBefore.replace(/^[^]*\n/, "\n");
  const tail = close(last, doc.sliceString(items.at(-1)!.to, rule.to));
  const body = lead + doc.sliceString(first.from, last.to) + tail;
  const head = rule.head + (rule.braces ? doc.sliceString(rule.node.from + rule.head.length, rule.from) : "");
  const text = head + body + (rule.braces ? "}" : "");
  const end = rule.braces ? rule.to + 1 : rule.to;
  const separator = (doc.sliceString(rule.from, rule.to).includes("\n") ? "\n\n" : "\n") + indent;

  const cut = { from: cutFrom, to: cutTo, insert: Text.of(gap.split("\n")) };
  const added = follows
    ? { from: end, insert: Text.of((separator + text).split("\n")) }
    : { from: rule.node.from, insert: Text.of((text + separator).split("\n")) };
  const at = follows ? end - (cutTo - cutFrom) + gap.length + separator.length : rule.node.from;
  return { changes: [cut, added], selection: { anchor: at + rule.head.length } };
}

export function introduceRulesetIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const found = state.readOnly ? null : introduced(state);
  if (!found) return [];
  return [
    {
      id: "introduceRuleset",
      label: tx`Introduce ruleset`,
      run: () => {
        if (view.state.doc !== state.doc || view.state.readOnly) return;
        view.dispatch({
          ...found,
          scrollIntoView: true,
          userEvent: "input.ruleset",
          annotations: isolateHistory.of("full"),
        });
      },
    },
  ];
}

export function activate(): () => void {
  return registerEditorContribution({
    id: "cssRuleset",
    // The syntax tree tells style sheet code apart in every language that embeds it.
    extensions: () => intentionProviders.of(introduceRulesetIntentions),
  });
}
