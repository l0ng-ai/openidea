/**
 * PyCharm's "Convert dict literal to dict constructor" and back on the dictionary at the caret:
 * `{'a': 1}` ↔ `dict(a=1)`. The values with their line breaks and comments stay as written.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

type Form = "constructor" | "literal";

const NODES: Record<Form, string> = { constructor: "CallExpression", literal: "DictionaryExpression" };
const LABELS: Record<Form, string> = {
  constructor: "Convert dict constructor to dict literal",
  literal: "Convert dict literal to dict constructor",
};

const KEYWORDS = new Set(
  (
    "False None True and as assert async await break class continue def del elif else except finally for from " +
    "global if import in is lambda nonlocal not or pass raise return try while with yield __debug__"
  ).split(" "),
);

interface Conversion {
  form: Form;
  node: SyntaxNode;
  changes: ChangeSpec[];
}

/** Whether `node` is evaluated in the scope of a class body, as a method's default values and annotations are. */
function inClassBody(node: SyntaxNode): boolean {
  for (let child = node, up = node.parent; up; child = up, up = up.parent) {
    if (up.name === "ClassDefinition") return true;
    if (up.name === "FunctionDefinition" && child.name === "Body") return false;
    if (up.name === "LambdaExpression" && child.name !== "ParamList") return false;
  }
  return false;
}

/** Whether the variable `name` is given a value here, by any kind of statement or pattern. */
export function isBinding(state: EditorState, name: SyntaxNode): boolean {
  const parent = name.parent!;
  const before = name.prevSibling?.name;
  if (/^(?:Function|Class|Type)Definition$/.test(parent.name)) return true;
  if (/^(?:TypeParam|CapturePattern)$/.test(parent.name)) return true;
  if (parent.name === "ParamList") return before !== "AssignOp";
  if (parent.name.endsWith("Pattern") && /^\*/.test(before ?? "")) return true;
  if (parent.name === "ImportStatement") {
    if (before === "." || name.nextSibling?.name === "as") return false;
    // `from dict import x`
    return parent.firstChild!.name !== "from" || parent.getChild("import")!.from < name.from;
  }
  let target = name;
  while (/^(?:Tuple|Array|Parenthesized)Expression$/.test(target.parent!.name)) target = target.parent!;
  // Read from the text: the parser doesn't take `with a as (b, c):` for a `with` item.
  if (/\bas\s*$/.test(state.sliceDoc(Math.max(0, target.from - 20), target.from))) return true;
  const statement = target.parent!.name;
  if (/^(?:AssignStatement|UpdateStatement|NamedExpression)$/.test(statement)) {
    for (let next = target.nextSibling; next; next = next.nextSibling)
      if (/^(?:AssignOp|UpdateOp|TypeDef)$/.test(next.name)) return true;
    return false;
  }
  for (let prev = target.prevSibling; prev; prev = prev.prevSibling) {
    if (prev.name === "for") return true;
    if (prev.name === "in") return false;
  }
  return false;
}

interface DictFacts {
  parameter: boolean;
  other: boolean;
}

const factsByTree = new WeakMap<Tree, DictFacts>();

/** The whole-tree facts about bindings of `dict`, computed once per syntax tree. */
function dictFacts(state: EditorState): DictFacts {
  const tree = syntaxTree(state);
  const cached = factsByTree.get(tree);
  if (cached) return cached;
  const facts: DictFacts = { parameter: false, other: false };
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "VariableName" || ref.to - ref.from !== 4 || state.sliceDoc(ref.from, ref.to) !== "dict") return;
      const name = ref.node;
      if (!isBinding(state, name)) return;
      if (name.parent!.name === "ParamList") {
        facts.parameter = true;
      } else {
        const owner = /^(?:Function|Class)Definition$/.test(name.parent!.name) ? name.parent! : name;
        // A member, such as pydantic's `def dict(self)`, is only visible directly in the class body.
        if (!inClassBody(owner)) facts.other = true;
      }
      if (facts.parameter && facts.other) return false;
    },
  });
  factsByTree.set(tree, facts);
  return facts;
}

/** Whether the file gives the name `dict` a meaning of its own that could reach `node`. */
function redefinesDict(state: EditorState, node: SyntaxNode): boolean {
  const facts = dictFacts(state);
  return facts.parameter || inClassBody(node) || facts.other;
}

/** Whether Python renames the keyword argument `name` at `node`: `__a` in a class is `_Class__a`. */
function isMangled(name: string, node: SyntaxNode): boolean {
  if (!name.startsWith("__") || name.endsWith("__")) return false;
  for (let up = node.parent; up; up = up.parent) if (up.name === "ClassDefinition") return true;
  return false;
}

/** The `key`, separator and value nodes of the entries between the brackets of `list`, or null when some entry differs. */
function entriesOf(list: SyntaxNode, key: string, separator: string): [SyntaxNode, SyntaxNode, SyntaxNode][] | null {
  const nodes: SyntaxNode[] = [];
  for (let child = list.firstChild!.nextSibling; child && child.to < list.to; child = child.nextSibling)
    if (child.name !== "Comment") nodes.push(child);
  const entries: [SyntaxNode, SyntaxNode, SyntaxNode][] = [];
  for (let i = 0; i < nodes.length; i += 4) {
    const [name, sign, value, comma] = nodes.slice(i, i + 4);
    if (name!.name !== key || sign?.name !== separator || !value || value.type.isError) return null;
    if (comma && comma.name !== ",") return null;
    entries.push([name!, sign, value]);
  }
  return entries;
}

const isBlank = (text: string) => /^[ \t]*$/.test(text);

function constructorChanges(state: EditorState, call: SyntaxNode): ChangeSpec[] | null {
  const args = call.getChild("ArgList");
  const callee = call.firstChild!;
  if (!args || callee.name !== "VariableName" || state.sliceDoc(callee.from, callee.to) !== "dict") return null;
  if (state.sliceDoc(args.to - 1, args.to) !== ")" || !isBlank(state.sliceDoc(callee.to, args.from))) return null;
  // The braces and quotes would end up in the string.
  for (let up = call.parent; up; up = up.parent) if (up.name === "FormatString") return null;
  const entries = entriesOf(args, "VariableName", "AssignOp");
  if (!entries) return null;
  const changes: ChangeSpec[] = [
    { from: call.from, to: args.from + 1, insert: "{" },
    { from: args.to - 1, to: args.to, insert: "}" },
  ];
  for (const [name, sign, value] of entries) {
    // Python reads identifiers in this form.
    const key = state.sliceDoc(name.from, name.to).normalize("NFKC");
    if (isMangled(key, call)) return null;
    const joined = isBlank(state.sliceDoc(name.to, sign.from));
    changes.push(
      { from: name.from, to: name.to, insert: `'${key}'` },
      { from: joined ? name.to : sign.from, to: sign.to, insert: sign.to === value.from ? ": " : ":" },
    );
  }
  return changes;
}

function literalChanges(state: EditorState, dict: SyntaxNode): ChangeSpec[] | null {
  if (state.sliceDoc(dict.to - 1, dict.to) !== "}") return null;
  const entries = entriesOf(dict, "String", ":");
  if (!entries) return null;
  // `return{}` needs no space, `return dict()` does.
  const space = /\w/.test(state.sliceDoc(dict.from - 1, dict.from)) ? " " : "";
  const changes: ChangeSpec[] = [
    { from: dict.from, to: dict.from + 1, insert: `${space}dict(` },
    { from: dict.to - 1, to: dict.to, insert: ")" },
  ];
  const seen = new Set<string>();
  for (const [key, sign, value] of entries) {
    const name = /^[uU]?(["'])([\p{XID_Start}_]\p{XID_Continue}*)\1$/u.exec(state.sliceDoc(key.from, key.to))?.[2];
    if (!name || name !== name.normalize("NFKC") || KEYWORDS.has(name) || seen.has(name) || isMangled(name, dict))
      return null;
    seen.add(name);
    const joined = isBlank(state.sliceDoc(key.to, sign.from));
    const sameLine = isBlank(state.sliceDoc(sign.to, value.from));
    changes.push(
      { from: key.from, to: key.to, insert: name },
      { from: joined ? key.to : sign.from, to: sameLine ? value.from : sign.to, insert: "=" },
    );
  }
  return changes;
}

/** The conversion of the innermost call or dictionary literal at the caret. */
function conversionAt(view: EditorView, form: Form): Conversion | null {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return null;
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(state.selection.main.head, side);
    while (node && node.name !== NODES[form]) node = node.parent;
    const changes = node && (form === "literal" ? literalChanges : constructorChanges)(state, node);
    if (changes) return redefinesDict(state, node!) ? null : { form, node: node!, changes };
  }
  return null;
}

export function pythonDictFormIntentions(view: EditorView): ContributedIntention[] {
  return (["constructor", "literal"] as const).flatMap((form) => {
    const listed = conversionAt(view, form);
    if (!listed) return [];
    return {
      id: `python.convertDict.${form}`,
      label: tx(LABELS[form]),
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown: convert only the dictionary it named.
        const now = conversionAt(view, form);
        if (now?.node.from === listed.node.from) view.dispatch({ changes: now.changes, userEvent: "input" });
      },
    };
  });
}
