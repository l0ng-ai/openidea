import { ensureSyntaxTree, indentUnit, language } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { commands, type CodeAction } from "@/platform/ipc";
import { applyCodeAction } from "../../intentions";
import { docOf, lspRequest, reportLspError } from "../../lsp";
import { chooseMembers } from "../../memberChooser";
import { showHint } from "../../hint";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import type { GenerateAction, GenerateRange } from "../languages";

function statements(scope: SyntaxNode) {
  return scope.getChildren("Statement").map((s) => (s.name === "AttributeItem" ? (s.getChild("Statement") ?? s) : s));
}

function implName(item: SyntaxNode) {
  if (item.name !== "ImplItem" || item.getChild("for")) return null;
  const type = item.getChild("Type");
  return type?.name === "GenericType" ? type.getChild("TypeIdentifier") : type?.name === "TypeIdentifier" ? type : null;
}

// The generated signatures use the struct's parameter names. Don't move them
// into a specialization or an impl that binds those parameters under other names.
function matchesParameters(state: EditorState, struct: SyntaxNode, impl: SyntaxNode) {
  const params = struct.getChild("TypeParamList");
  const args = impl.getChild("Type")?.getChild("TypeArgList");
  if (!params || !args) return !params && !args;
  const names: string[] = [];
  for (let p = params.firstChild; p; p = p.nextSibling) {
    if (p.type.isAnonymous || p.name.endsWith("Comment")) continue;
    let name = p;
    while (name.firstChild && name.name !== "ConstParameter") name = name.firstChild;
    if (name.name === "ConstParameter") name = name.getChild("BoundIdentifier") ?? name;
    if (name.name === "TypeIdentifier" || name.name === "Lifetime" || name.name === "BoundIdentifier")
      names.push(state.sliceDoc(name.from, name.to));
  }
  return (
    state
      .sliceDoc(args.from + 1, args.to - 1)
      .replace(/\s+/g, "")
      .replace(/,$/, "") === names.join(",")
  );
}

interface Field {
  name: string;
  type: string;
  node: SyntaxNode;
}

/** Ask about the struct, keeping the clicked inherent impl as the insertion target. */
export function rustGenerateRange(state: EditorState): GenerateRange | undefined {
  const { doc } = state;
  const { from, to } = state.selection.main;
  const tree = ensureSyntaxTree(state, doc.length, 50);
  // A whole-line selection can start on an attribute and end after the newline.
  const end = from + state.sliceDoc(from, to).trimEnd().length;
  let item: SyntaxNode | null = tree?.resolveInner(end, end === from ? 1 : -1) ?? null;
  while (item && item.name !== "StructItem" && item.name !== "ImplItem") item = item.parent;
  if (!item) return;
  const outer = item.parent?.name === "AttributeItem" ? item.parent : item;
  if (from < outer.from && state.sliceDoc(from, outer.from).trim()) return;
  const scope = outer.parent;
  const text = (n: SyntaxNode | null) => (n ? doc.sliceString(n.from, n.to) : "");
  const name = text(item.name === "StructItem" ? item.getChild("TypeIdentifier") : implName(item));
  if (!name || !scope) return;
  const siblings = statements(scope);
  const struct =
    item.name === "StructItem"
      ? item
      : siblings.find((s) => s.name === "StructItem" && text(s.getChild("TypeIdentifier")) === name);
  const list = struct?.getChild("FieldDeclarationList");
  const id = struct?.getChild("TypeIdentifier");
  if (!struct || !list?.getChild("}") || !id) return;
  if (item === struct && from < list.from && end > list.from && end < list.to) return;
  if (item !== struct && !matchesParameters(state, struct, item)) return;
  const fields: Field[] = [];
  for (const node of list.getChildren("FieldDeclaration")) {
    const name = text(node.getChild("FieldIdentifier"));
    const type = text(node.getChild("Type"));
    if (!name || !type) return;
    fields.push({ name, type, node });
  }
  if (!fields.length) return;
  const target = item.name === "ImplItem" ? item.getChild("DeclarationList") : null;
  if (item.name === "ImplItem" && !target?.getChild("}")) return;
  const taken = new Set<string>();
  for (const sibling of siblings) {
    if (text(implName(sibling)) !== name) continue;
    const body = sibling.getChild("DeclarationList");
    if (!body) continue;
    for (const method of statements(body)) {
      if (method.name === "FunctionItem") taken.add(text(method.getChild("BoundIdentifier")).replace(/^r#/, ""));
    }
  }
  return {
    from: from >= id.from && from < id.to ? from : id.from,
    to: list.to,
    prepare: (view, actions) => prepare(view, actions, { state, fields, taken, target }),
  };
}

const accessors = [
  {
    assist: "Generate a getter method",
    title: "Choose Fields to Generate Getters For",
    method: (name: string) => name,
  },
  {
    assist: "Generate a mut getter method",
    title: "Choose Fields to Generate Getters For",
    method: (name: string) => name + "_mut",
  },
  {
    assist: "Generate a setter method",
    title: "Choose Fields to Generate Setters For",
    method: (name: string) => "set_" + name,
  },
];

interface Context {
  state: EditorState;
  fields: Field[];
  taken: Set<string>;
  target: SyntaxNode | null;
}

async function prepare(view: EditorView, actions: CodeAction[], context: Context): Promise<GenerateAction[]> {
  const { state, target, taken } = context;
  if (view.state.doc !== state.doc) return [];
  const rows = await Promise.all(accessors.map((g) => accessor(view, context, actions, g)));
  if (view.state.doc !== state.doc) return [];
  const result: GenerateAction[] = rows.filter((row) => row !== undefined);
  for (const action of actions) {
    if (accessors.some((g) => g.assist === action.title)) continue;
    if (action.title !== "Generate `new`") result.push(action);
    else if (!taken.has("new")) {
      result.push(target ? { ...action, run: () => generate(view, context, [{ action }]) } : action);
    }
  }
  return result;
}

async function accessor(view: EditorView, context: Context, actions: CodeAction[], g: (typeof accessors)[number]) {
  const { state, fields, taken } = context;
  const doc = docOf(view);
  if (!doc) return;
  const batch = actions.find((a) => a.title === g.assist);
  // rust-analyzer omits the batch assist if one method exists in its first impl.
  // Ask for the remaining contiguous runs, not for every individual field.
  const runs: Field[][] = [];
  let start = 0;
  for (const [i, f] of fields.entries()) {
    if (!taken.has(g.method(f.name.replace(/^r#/, "")))) continue;
    if (i > start) runs.push(fields.slice(start, i));
    start = i + 1;
  }
  if (start < fields.length) runs.push(fields.slice(start));
  if (!runs.length || (!batch && start === 0)) return;
  const available = runs.flat();
  const groups = batch ? [fields] : runs;
  const query = async (group: Field[]) => {
    const range = offsetsToRange(state.doc, group[0]!.node.from, group.at(-1)!.node.to);
    const offered = await lspRequest(() => commands.lspCodeActions(doc.doc, range, []));
    return offered.find((a) => a.title === g.assist && !a.disabledReason);
  };
  const first = batch ?? (await query(groups[0]!));
  if (!first) return;
  const run = async () => {
    if (view.state.doc !== state.doc) return;
    const ids = await chooseMembers(view, {
      title: g.title,
      members: available.map((f) => ({
        id: f.name,
        label: f.name,
        detail: ": " + f.type,
        icon: "field",
        checked: true,
      })),
    });
    if (!ids?.length || view.state.doc !== state.doc) return;
    if (batch && !context.target && ids.length === fields.length) return applyCodeAction(view, batch);
    const selected = new Set(ids);
    const chosen = groups.filter((group) => group.some((f) => selected.has(f.name)));
    await generate(
      view,
      context,
      chosen.map((group) => ({ action: group === groups[0] ? first : query(group), group })),
      selected,
    );
  };
  return { ...first, run };
}

interface Request {
  action: CodeAction | Promise<CodeAction | undefined>;
  group?: Field[];
}

/** Keep the server's signatures and borrow conversions (e.g. String → &str). */
async function resolve(view: EditorView, request: Request, selected?: Set<string>) {
  const ctx = docOf(view);
  const action = await request.action;
  if (!ctx || !action) return;
  const full = action.edit ? action : await lspRequest(() => commands.lspResolveCodeAction(ctx.doc, action));
  const file = full.edit?.files[0];
  if (
    full.command ||
    full.edit?.files.length !== 1 ||
    file?.kind !== "edit" ||
    file.path !== ctx.path ||
    file.edits.length !== 1
  )
    return;
  const edit = file.edits[0]!;
  const { from, to } = rangeToOffsets(view.state.doc, edit.range);
  if (view.state.sliceDoc(from, to).trim()) return;
  const code = edit.new_text;
  const root = view.state.facet(language)?.parser.parse(code).topNode;
  const scope = root?.getChild("ImplItem")?.getChild("DeclarationList") ?? root;
  const methods = scope?.getChildren("FunctionItem");
  if (methods?.length !== (request.group?.length ?? 1)) return;
  const pieces = methods
    .filter((_, i) => !request.group || selected?.has(request.group[i]!.name))
    .map((m) => code.slice(m.from, m.to));
  return { full, file, edit, methods, pieces };
}

async function generate(view: EditorView, { state, target }: Context, requests: Request[], selected?: Set<string>) {
  if (view.state.doc !== state.doc) return;
  try {
    const edits = await Promise.all(requests.map((request) => resolve(view, request, selected)));
    if (view.state.doc !== state.doc) return;
    const first = edits[0];
    if (!first || edits.some((e) => !e)) return showHint(view, "Nothing to generate here");
    const { full, file, edit, methods } = first;
    const parts = edits.flatMap((e) => e!.pieces);
    const code = edit.new_text;
    const before = code.slice(0, methods[0]!.from);
    const after = code.slice(methods.at(-1)!.to);
    const indent = /[ \t]*$/.exec(before)![0];
    let range = edit.range;
    let new_text = before + parts.join("\n\n" + indent) + after;
    if (target) {
      const close = target.getChild("}")!;
      const last = close.prevSibling!;
      const base = /^[ \t]*/.exec(state.doc.lineAt(target.from).text)![0];
      const prefix = base + state.facet(indentUnit);
      const body = parts.map((p) => prefix + p).join("\n\n");
      range = offsetsToRange(state.doc, last.to, close.from);
      new_text = (last.name === "{" ? "\n" : "\n\n") + body + "\n" + base;
    }
    await applyCodeAction(view, {
      ...full,
      edit: { ...full.edit!, files: [{ ...file, edits: [{ range, new_text }] }] },
    });
  } catch (e) {
    reportLspError(view, e, true);
  }
}
