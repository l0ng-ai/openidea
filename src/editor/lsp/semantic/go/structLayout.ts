/**
 * GoLand's Update struct layout: orders the fields of a struct from the largest alignment to the
 * smallest, which leaves the least padding between them. Sizes are those of 64-bit platforms.
 */
import { Channel } from "@tauri-apps/api/core";
import { isolateHistory } from "@codemirror/commands";
import { language, syntaxTree } from "@codemirror/language";
import { Text, type ChangeSpec, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Parser, SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { commands, nextRequestId, type Location, type Pos } from "@/platform/ipc";
import { readManyFileLines, withDocument } from "../../files";
import { showHint } from "../../hint";
import { docOf, lspRequest } from "../../lsp";
import { offsetToPos, posToOffset } from "../../positions";

interface Layout {
  size: number;
  align: number;
}

const scalar = (size: number): Layout => ({ size, align: size });
/** Strings, slices and interfaces are made of pointer-sized words. */
const words = (count: number): Layout => ({ size: count * 8, align: 8 });

const PREDECLARED = new Map<string, Layout>([
  ...["bool", "byte", "int8", "uint8"].map((n) => [n, scalar(1)] as const),
  ...["int16", "uint16"].map((n) => [n, scalar(2)] as const),
  ...["int32", "uint32", "rune", "float32"].map((n) => [n, scalar(4)] as const),
  ...["int", "uint", "uintptr", "int64", "uint64", "float64"].map((n) => [n, scalar(8)] as const),
  ["complex64", { size: 8, align: 4 }],
  ["complex128", words(2)],
  ["string", words(2)],
  ["error", words(2)],
  ["any", words(2)],
]);

/** Common standard library types, by import path; only those whose size is the same in every Go release. */
const STANDARD = new Map<string, Layout>([
  ["context.Context", words(2)],
  ["encoding/json.RawMessage", words(3)],
  ["io.Reader", words(2)],
  ["io.ReadCloser", words(2)],
  ["io.Writer", words(2)],
  ["sync.Mutex", { size: 8, align: 4 }],
  ["sync.Once", { size: 12, align: 4 }],
  ["sync.RWMutex", { size: 24, align: 4 }],
  ["sync/atomic.Bool", scalar(4)],
  ["sync/atomic.Int32", scalar(4)],
  ["sync/atomic.Uint32", scalar(4)],
  ["sync/atomic.Int64", scalar(8)],
  ["sync/atomic.Uint64", scalar(8)],
  ["sync/atomic.Pointer", words(1)],
  ["sync/atomic.Value", words(2)],
  ["time.Duration", scalar(8)],
  ["time.Month", scalar(8)],
  ["time.Time", words(3)],
  ["time.Weekday", scalar(8)],
]);

const roundUp = (size: number, align: number) => Math.ceil(size / align) * align;

/** The layout of a struct with `fields` in this order. */
function structLayout(fields: readonly Layout[]): Layout {
  let size = 0;
  let align = 1;
  for (const field of fields) {
    size = roundUp(size, field.align) + field.size;
    align = Math.max(align, field.align);
  }
  // A pointer to an empty last field must not point past the struct.
  if (size > 0 && fields.at(-1)?.size === 0) size++;
  return { size: roundUp(size, align), align };
}

/** The node of a field's or type declaration's type: its last child that is one. */
function typeOf(node: SyntaxNode): SyntaxNode | null {
  let child = node.lastChild;
  while (child && (/Comment$/.test(child.name) || child.name === "String")) child = child.prevSibling;
  return child;
}

/** Sizes of the types written in one file. A type declared in another one has none. */
class FileTypes {
  private readonly specs = new Map<string, SyntaxNode | null>();
  private readonly imports = new Map<string, string>();
  private readonly resolving = new Set<string>();

  constructor(
    private readonly doc: Text,
    tree: Tree,
  ) {
    tree.iterate({
      enter: ({ name, node }) => {
        if (name === "TypeSpec") {
          const declared = this.text(node.getChild("DefName"));
          const decl = node.parent?.name === "SpecList" ? node.parent.parent : node.parent;
          // A type declared in a function may hide one of another file, or not reach the struct.
          this.specs.set(declared, decl?.parent?.name === "SourceFile" ? node : null);
        } else if (name === "ImportSpec") {
          const path = this.text(node.getChild("String")).slice(1, -1);
          const alias = this.text(node.getChild("DefName"));
          this.imports.set(alias || path.slice(path.lastIndexOf("/") + 1), path);
        }
      },
    });
  }

  private text(node: SyntaxNode | null): string {
    return node ? this.doc.sliceString(node.from, node.to) : "";
  }

  /** The layout of all the names a field declares (`a, b int`), or null when it isn't known. */
  fieldLayout(field: SyntaxNode): Layout | null {
    const count = field.getChildren("FieldName").length || 1;
    const type = typeOf(field);
    const layout = field.getChild("*") ? words(1) : type && this.layoutOf(type);
    return layout && { size: layout.size * count, align: layout.align };
  }

  private layoutOf(type: SyntaxNode): Layout | null {
    switch (type.name) {
      case "PointerType":
      case "MapType":
      case "ChannelType":
      case "FunctionType":
        return words(1);
      case "SliceType":
        return words(3);
      case "InterfaceType":
        return words(2);
      case "ParenthesizedType": {
        const inner = type.firstChild?.nextSibling;
        return inner ? this.layoutOf(inner) : null;
      }
      case "ArrayType": {
        const length = this.text(type.getChild("Number")).replace(/_/g, "");
        const element = type.lastChild && this.layoutOf(type.lastChild);
        // A constant's value isn't known here, and `010` is octal.
        if (!element || !/^(?:0|[1-9]\d*|0x[\da-f]+)$/i.test(length)) return null;
        return { size: element.size * Number(length), align: element.align };
      }
      case "StructType": {
        const fields = type.getChild("StructBody")?.getChildren("FieldDecl") ?? [];
        const layouts = fields.map((f) => this.fieldLayout(f));
        return layouts.every((l) => l !== null) ? structLayout(layouts.flatMap((l) => l ?? [])) : null;
      }
      case "ParameterizedType": {
        const base = type.firstChild;
        return base?.name === "QualifiedType" ? this.layoutOf(base) : null;
      }
      case "QualifiedType": {
        const [pkg = "", name = ""] = this.text(type).split(".");
        return STANDARD.get(`${this.imports.get(pkg)}.${name}`) ?? null;
      }
      case "TypeName":
        return this.named(type);
      default:
        return null;
    }
  }

  private named(node: SyntaxNode): Layout | null {
    const name = this.text(node);
    for (let up: SyntaxNode | null = node; up; up = up.parent) {
      // `[K, V any]`: the last name is the constraint.
      const params = up.getChild("TypeParams")?.getChildren("TypeParam") ?? [];
      if (params.some((p) => p.getChildren("TypeName").some((n) => n.to < p.to && this.text(n) === name))) return null;
    }
    const spec = this.specs.get(name);
    if (spec === undefined) return PREDECLARED.get(name) ?? null;
    const type = spec && typeOf(spec);
    if (!type || this.resolving.has(name)) return null;
    this.resolving.add(name);
    const layout = this.layoutOf(type);
    this.resolving.delete(name);
    return layout;
  }
}

/** A field with the comments above and beside it, as whole lines. */
interface FieldLines {
  from: number;
  to: number;
  layout: Layout;
}

export interface StructLayoutFix {
  name: string;
  at: number;
  before: number;
  after: number;
  changes: ChangeSpec[];
}

function fieldLines(doc: Text, body: SyntaxNode, types: FileTypes): FieldLines[] | null {
  const out: FieldLines[] = [];
  /** The first line that a field can take. */
  let free = doc.lineAt(body.from).number + 1;
  /** First line of the comments right above the next field. */
  let above: number | null = null;
  for (let node = body.firstChild?.nextSibling; node && node.name !== "}"; node = node.nextSibling) {
    const first = doc.lineAt(node.from).number;
    const last = doc.lineAt(node.to).number;
    const line = doc.line(first);
    const leads = !line.text.slice(0, node.from - line.from).trim();
    if (/Comment$/.test(node.name)) {
      if (first < free) {
        // Beside the previous field.
        if (last >= free) return null;
      } else {
        if (above === null || doc.line(first - 1).text.trim() === "") above = first;
        free = last + 1;
      }
      continue;
    }
    if (node.name !== "FieldDecl") {
      if (node.name === ";") continue;
      return null;
    }
    const layout = types.fieldLayout(node);
    // Fields that share a line can't change places by line, and a blank field is there for the layout.
    if (!layout || !leads || first < free) return null;
    if (node.getChildren("FieldName").some((n) => doc.sliceString(n.from, n.to) === "_")) return null;
    const start: number = above !== null && doc.line(first - 1).text.trim() ? above : first;
    out.push({ from: doc.line(start).from, to: doc.line(last).to, layout });
    above = null;
    free = last + 1;
  }
  return doc.lineAt(body.to).number >= free ? out : null;
}

/** The better field order of the struct whose declaration has `pos` between its start and its `{`, or null. */
export function structLayoutFix(state: EditorState, pos: number): StructLayoutFix | null {
  const tree = syntaxTree(state);
  let found: SyntaxNode | null = null;
  tree.iterate({
    from: pos,
    to: pos,
    enter: ({ name, node }) => {
      if (name !== "TypeDecl") return;
      const alone = node.getChild("TypeSpec");
      for (const spec of alone ? [alone] : (node.getChild("SpecList")?.getChildren("TypeSpec") ?? [])) {
        const open = spec.getChild("StructType")?.getChild("StructBody")?.from;
        if (open !== undefined && (alone ? node : spec).from <= pos && pos <= open + 1) found = spec;
      }
    },
  });
  return found && layoutFixOf(state.doc, tree, found);
}

/** The better field order of the struct of the type declaration `spec`. */
export function layoutFixOf(doc: Text, tree: Tree, spec: SyntaxNode): StructLayoutFix | null {
  const name = spec.getChild("DefName");
  const body = spec.getChild("StructType")?.getChild("StructBody");
  if (!name || body?.lastChild?.name !== "}" || body.getChild("⚠")) return null;
  const fields = fieldLines(doc, body, new FileTypes(doc, tree));
  if (!fields) return null;
  // Empty fields first: at the end one would add padding. Equal ones keep their order.
  const sorted = [...fields].sort(
    ({ layout: a }, { layout: b }) => Number(a.size > 0) - Number(b.size > 0) || b.align - a.align,
  );
  const before = structLayout(fields.map((f) => f.layout)).size;
  const after = structLayout(sorted.map((f) => f.layout)).size;
  if (after >= before) return null;
  const changes = fields.flatMap((slot, i) => {
    const field = sorted[i]!;
    return field === slot ? [] : [{ from: slot.from, to: slot.to, insert: doc.slice(field.from, field.to) }];
  });
  return { name: doc.sliceString(name.from, name.to), at: name.from, before, after, changes };
}

/** Whether a literal's `{…}` lists values of the struct without field names. */
type LiteralCheck = (literal: SyntaxNode) => boolean;

const listsUnnamed: LiteralCheck = (literal) => literal.getChildren("Element").some((e) => !e.getChild("Key"));

/** The check for literals of `type`, where the name at `at` stands for a type checked by `named`. */
function checkOf(type: SyntaxNode | null, at: number, named: LiteralCheck): LiteralCheck {
  if (!type || at < type.from || at >= type.to) return () => false;
  /** Checks the `{…}` written without a type as elements, or as keys and values of a map. */
  const elided = (key: LiteralCheck, value: LiteralCheck) => (literal: SyntaxNode) =>
    literal.getChildren("Element").some((element) => {
      const keyNode = element.getChild("Key")?.firstChild;
      const valueNode = element.lastChild;
      return (
        (keyNode?.name === "LiteralValue" && key(keyNode)) || (valueNode?.name === "LiteralValue" && value(valueNode))
      );
    });
  switch (type.name) {
    case "PointerType":
    case "ParenthesizedType":
      return checkOf(type.getChild("*")?.nextSibling ?? type.getChild("(")?.nextSibling ?? null, at, named);
    case "SliceType":
    case "ArrayType":
      return elided(() => false, checkOf(type.lastChild, at, named));
    case "MapType":
      return elided(checkOf(type.getChild("[")?.nextSibling ?? null, at, named), checkOf(type.lastChild, at, named));
    case "ParameterizedType":
      // `List[Point]{{1, 2}}`: what the type argument is used for isn't known, so any nested literal counts.
      if (type.firstChild && at >= type.firstChild.to)
        return elided(
          () => true,
          () => true,
        );
      return named;
    default:
      return named;
  }
}

interface NamedType extends Pos {
  path: string;
  check: LiteralCheck;
}

/** What the usage of a type at `at` means for the field order: values without names, or another type made of it. */
function usageAt(
  tree: Tree,
  at: number,
  check: LiteralCheck,
): { breaks?: boolean; derived?: { name: SyntaxNode; check: LiteralCheck } } {
  for (let node: SyntaxNode | null = tree.resolveInner(at, 1); node; node = node.parent) {
    // The parser gave up here, on valid code too, so a literal would go unnoticed.
    if (node.type.isError) throw new Error("not parsed");
    if (node.name === "TypedLiteral") {
      const literal = node.getChild("LiteralValue");
      if (literal && at < literal.from) return { breaks: checkOf(node.firstChild, at, check)(literal) };
    }
    if (/^(?:StructType|FunctionType|InterfaceType|TypeParams|Block)$/.test(node.name)) break;
    if (node.name === "TypeSpec") {
      const name = node.getChild("DefName");
      return name ? { derived: { name, check: checkOf(typeOf(node), at, check) } } : {};
    }
  }
  return {};
}

/**
 * The literals that list the values of the struct declared at `start` without field names, also
 * through the types made of it (`type Points []Point`). Another field order would give their values
 * to other fields, without an error where the types allow it. Throws when the search is incomplete.
 */
async function unkeyedLiterals(start: Omit<NamedType, "check">, parser: Parser): Promise<Location[]> {
  const breaking = new Map<string, Location>();
  const seen = new Set<string>();
  const queue: NamedType[] = [{ ...start, check: listsUnnamed }];
  for (let type = queue.pop(); type; type = queue.pop()) {
    const { path, line, col, check } = type;
    // oxlint-disable-next-line no-await-in-loop -- a type made of the struct is known after its usages
    const refs = await withDocument(path, (doc) =>
      lspRequest(() =>
        commands.lspReferences(nextRequestId(), doc, { line, col }, false, true, false, false, new Channel()),
      ),
    );
    if (refs.incomplete) throw new Error("incomplete");
    // oxlint-disable-next-line no-await-in-loop -- as above
    const files = await readManyFileLines(refs.locations.map((l) => l.path));
    const parsed = new Map<string, { doc: Text; tree: Tree }>();
    for (const usage of refs.locations) {
      const lines = files.get(usage.path);
      if (!lines) throw new Error(`cannot read ${usage.path}`);
      let file = parsed.get(usage.path);
      if (!file) {
        const doc = Text.of(lines);
        parsed.set(usage.path, (file = { doc, tree: parser.parse(doc.toString()) }));
      }
      const key = `${usage.path}:${usage.range.start.line}:${usage.range.start.col}`;
      const { breaks, derived } = usageAt(file.tree, posToOffset(file.doc, usage.range.start), check);
      if (breaks) breaking.set(key, usage);
      if (derived && !seen.has(key)) {
        seen.add(key);
        queue.push({ path: usage.path, ...offsetToPos(file.doc, derived.name.from), check: derived.check });
      }
    }
  }
  return [...breaking.values()];
}

/** Reorders the fields once Find Usages shows that no literal depends on their order; otherwise says why not. */
async function updateLayout(view: EditorView): Promise<void> {
  const { state } = view;
  const path = docOf(view)?.path;
  const parser = state.facet(language)?.parser;
  // The document may have changed while the popup waited for the language server.
  const fix = structLayoutFix(state, state.selection.main.head);
  if (!fix || !path || !parser) return;
  let literals: Location[];
  try {
    literals = await unkeyedLiterals({ path, ...offsetToPos(state.doc, fix.at) }, parser);
  } catch {
    showHint(view, tx`Cannot reorder the fields of '${fix.name}': its usages could not be searched`, {
      tone: "warning",
    });
    return;
  }
  if (view.state.doc !== state.doc || view.state.readOnly) return;
  if (literals.length) {
    const message = tx`Cannot reorder the fields of '${fix.name}': it is created without field names`;
    showHint(view, message, { tone: "warning" });
    void executeAction("find.showUsageResults", { symbol: fix.name, locations: literals });
    return;
  }
  view.dispatch({ changes: fix.changes, userEvent: "input", annotations: isolateHistory.of("full") });
}

export function goStructLayoutIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const doc = docOf(view);
  if (state.readOnly || !doc || doc.readOnly || !state.selection.main.empty) return [];
  const fix = structLayoutFix(state, state.selection.main.head);
  if (!fix) return [];
  return [
    {
      id: "go.structLayout",
      label: tx`Update struct '${fix.name}' layout (${fix.before} → ${fix.after} bytes)`,
      icon: "bulb",
      run: () => updateLayout(view),
    },
  ];
}
