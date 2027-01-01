/** PyCharm's Convert to variable annotation: `x = []  # type: List[int]` becomes `x: List[int] = []`. */
import { language, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { annotationMinor, BUILTINS, declaredGlobal, minorNeeded, scopeOf } from "./typeHints";

/** The type, which may have a `#` in a string, and the comment after it. */
const TYPE_COMMENT = /^#[ \t]*type:[ \t]*((?:"[^"]*"|'[^']*'|[^#'"])+)(#.*)?$/;

const TYPE_NODES = new Set([
  "VariableName",
  "MemberExpression",
  "PropertyName",
  "String",
  "None",
  "Boolean",
  "Number",
  "UnaryExpression",
  "ArithOp",
  "BinaryExpression",
  "BitOp",
  "Ellipsis",
  "ArrayExpression",
  "TupleExpression",
  "ParenthesizedExpression",
]);

/** The parse tree of `(type)`, or null when it isn't one type. */
function parseType(state: EditorState, type: string): SyntaxNode | null {
  const code = `(${type})`;
  const statement = state.facet(language)?.parser.parse(code).topNode.firstChild;
  const parens = statement?.firstChild;
  // `int, str` makes a tuple of the parentheses.
  if (!parens || statement.to !== code.length || parens.name !== "ParenthesizedExpression") return null;
  let valid = /^(?:VariableName|MemberExpression|String|None|BinaryExpression|ParenthesizedExpression)$/.test(
    parens.firstChild!.nextSibling!.name,
  );
  parens.cursor().iterate(({ name, type: { isError }, from, to, node }) => {
    if (isError || (/^\w/.test(name) && !TYPE_NODES.has(name))) valid = false;
    if (name === "BitOp" && code.slice(from, to) !== "|") valid = false;
    // The minus of `Literal[-1]`, but not `read-only`.
    if (name === "ArithOp" && node.parent?.name === "BinaryExpression") valid = false;
  });
  return valid ? parens : null;
}

/** Common built-in classes besides {@link BUILTINS}. */
const BUILTIN_CLASSES = new Set([
  "type",
  "range",
  "slice",
  "memoryview",
  "BaseException",
  "Exception",
  "AttributeError",
  "ImportError",
  "IndexError",
  "KeyError",
  "LookupError",
  "NotImplementedError",
  "OSError",
  "RuntimeError",
  "TypeError",
  "ValueError",
  "Warning",
]);

/** What a name is bound to: something of `typing`, another possible type, or a value that is no type. */
type Bindings = Map<string, "typing" | "type" | null>;

const TYPING = /^typing(?:_extensions)?$/;

/** Adds what the statements of `body` before `pos` bind for certain: not what is under `if TYPE_CHECKING:`. */
function addBindings(state: EditorState, body: SyntaxNode, pos: number, bound: Bindings): Bindings {
  const text = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  for (let node = body.firstChild; node && node.to <= pos; node = node.nextSibling) {
    const name = node.getChild("VariableName");
    switch (node.name) {
      case "StatementGroup":
      case "DecoratedStatement":
        addBindings(state, node, pos, bound);
        break;
      case "TryStatement": {
        // Only what every branch binds: `except ImportError: pass` leaves the name out.
        const [first, ...others] = node.getChildren("Body").map((branch) => addBindings(state, branch, pos, new Map()));
        for (const [key, value] of first ?? [])
          if (others.every((other) => other.has(key))) bound.set(key, others.every((o) => o.get(key)) ? value : null);
        break;
      }
      case "ImportStatement":
        if (node.firstChild!.name === "from") {
          const kind = name && TYPING.test(text(name)) && name.nextSibling?.name === "import" ? "typing" : "type";
          for (const imported of node.getChildren("VariableName", "import"))
            if (imported.nextSibling?.name !== "as") bound.set(text(imported), kind);
        } else {
          for (const part of text(node)
            .replace(/^import/, "")
            .split(",")) {
            const [module, , alias] = part.trim().split(/\s+/);
            bound.set(alias ?? module!.split(".")[0]!, TYPING.test(module!) ? "typing" : "type");
          }
        }
        break;
      case "ClassDefinition":
      case "TypeDefinition":
        if (name) bound.set(text(name), "type");
        break;
      case "FunctionDefinition":
        if (name) bound.set(text(name), null);
        break;
      case "AssignStatement": {
        const target = node.firstChild!;
        const value = node.getChild("AssignOp")?.nextSibling;
        // `A = int`, `A = List[int]` or `A = NewType("A", int)`, but not `A = None`.
        const kind = value && /^(?:VariableName|MemberExpression|CallExpression)$/.test(value.name) ? "type" : null;
        if (value && target.name === "VariableName") bound.set(text(target), kind);
        break;
      }
      case "DeleteStatement":
        for (const deleted of node.getChildren("VariableName")) bound.set(text(deleted), null);
    }
  }
  return bound;
}

/**
 * Whether `type`, as an annotation at `pos` in `scope`, may raise an error when Python evaluates it, which it never
 * did in a comment or docstring. `minor` is the lowest Python 3 version of the project. `assigned` is the variable
 * the annotation is for, if any.
 */
function needsQuotes(
  state: EditorState,
  scope: SyntaxNode,
  pos: number,
  type: string,
  parsed: SyntaxNode,
  minor: number,
  assigned?: string,
): boolean {
  // Python 3.14 evaluates annotations only on demand.
  if (minor >= 14) return false;
  if (minorNeeded(type) > minor) return true;
  const bound: Bindings = new Map();
  // The locals of a function around it may hide the module's names.
  if (!enclosing(scope, "FunctionDefinition")) addBindings(state, syntaxTree(state).topNode, pos, bound);
  const body = scope.getChild("Body");
  if (body) addBindings(state, body, pos, bound);
  // The value is assigned first, so `date = None  # type: date` would read None.
  if (assigned !== undefined) bound.set(assigned, null);

  const code = `(${type})`;
  const kindOf = (name: string) =>
    bound.has(name) ? bound.get(name) : BUILTINS.has(name) || BUILTIN_CLASSES.has(name) ? "builtin" : null;
  let quotes = false;
  parsed.cursor().iterate(({ name, from, to, node }) => {
    // In a class, `__A` reads `_C__A`.
    if (name === "VariableName")
      quotes ||= !kindOf(code.slice(from, to)) || (!!body && /^__/.test(code.slice(from, to)));
    // `hashlib._Hash` is only in the stubs.
    if (name === "PropertyName") quotes ||= code[from] === "_";
    // `int | "A"` is an error, and so is `C[int]` when only the stubs of `C` make it generic.
    if (name === "BinaryExpression") quotes ||= !!node.getChild("String");
    if (name === "MemberExpression" && node.getChild("["))
      quotes ||= kindOf(/^\w*/.exec(code.slice(from, to))![0]) === "type";
  });
  return quotes;
}

/**
 * `type` as Python can evaluate it for an annotation at `pos` in `scope`: in quotes where evaluating it may raise an
 * error. Null when it isn't one type or can't be quoted. The parameters are those of {@link needsQuotes}.
 */
export function evaluatedAnnotation(
  state: EditorState,
  scope: SyntaxNode,
  pos: number,
  type: string,
  minor: number,
  assigned?: string,
): string | null {
  const parsed = parseType(state, type);
  if (!parsed) return null;
  // In quotes already.
  if (parsed.firstChild!.nextSibling!.name === "String") return type;
  if (!needsQuotes(state, scope, pos, type, parsed, minor, assigned)) return type;
  const quote = type.includes('"') ? "'" : '"';
  return type.includes(quote) || type.includes("\\") ? null : quote + type + quote;
}

/** Whether annotating a name of class `scope` makes it a field, as in a dataclass. */
function becomesField(state: EditorState, scope: SyntaxNode, value: SyntaxNode): boolean {
  if (scope.name !== "ClassDefinition") return false;
  const bases = scope.getChild("ArgList");
  if (bases && /\b(?:NamedTuple|Struct)\b/.test(state.sliceDoc(bases.from, bases.to))) return true;
  if (scope.parent?.name !== "DecoratedStatement") return false;
  // `x = attr.ib()` is a field already, and `attr.ib(type=int)` takes no annotation.
  const code = state.sliceDoc(value.from, value.to);
  return !/^(?:attrs?\.)?(?:ib|attrib|field)\(/.test(code) || /\btype\s*=/.test(code);
}

const isBlank = (text: string) => /^[ \t]*$/.test(text);

function enclosing(node: SyntaxNode | null, name: string): SyntaxNode | null {
  while (node && node.name !== name) node = node.parent;
  return node;
}

/** The assignment that `pos` is in or after, on the same line, and the comment that ends its line. */
function commentedAssignmentAt(state: EditorState, pos: number): { statement: SyntaxNode; comment: SyntaxNode } | null {
  const tree = syntaxTree(state);
  const line = state.doc.lineAt(pos);
  const next = pos + /^[ \t]*/.exec(line.text.slice(pos - line.from))![0].length;
  let statement =
    enclosing(tree.resolveInner(pos, -1), "AssignStatement") ??
    enclosing(tree.resolveInner(next, 1), "AssignStatement");
  if (!statement) {
    // The caret is at the comment, which isn't always next to the assignment in the tree.
    const start = (enclosing(tree.resolveInner(next, 1), "Comment") ?? enclosing(tree.resolveInner(pos, -1), "Comment"))
      ?.from;
    if (start === undefined || start < line.from) return null;
    const end = line.from + line.text.slice(0, start - line.from).trimEnd().length;
    statement = enclosing(tree.resolveInner(end, -1), "AssignStatement");
    if (statement?.to !== end) return null;
  }
  const last = state.doc.lineAt(statement.to);
  const comment = enclosing(tree.resolveInner(last.to, -1), "Comment");
  if (!comment || comment.from < statement.to || !isBlank(state.sliceDoc(statement.to, comment.from))) return null;
  return { statement, comment };
}

/** The changes that turn the type comment at `pos` into an annotation, or null when there is none to convert. */
function convertAt(state: EditorState, pos: number, minor: number): ChangeSpec[] | null {
  // Python 3.6 added variable annotations; 0 is an unknown version.
  if (minor > 0 && minor < 6) return null;
  const found = commentedAssignmentAt(state, pos);
  if (!found || hasError(found.statement)) return null;
  const { statement, comment } = found;

  const target = statement.firstChild!;
  const assign = target.nextSibling;
  const value = assign?.nextSibling;
  // Only `name = value` and `a.b = value`: chained and unpacked targets take no annotation.
  if (assign?.name !== "AssignOp" || !value || statement.getChildren("AssignOp").length > 1) return null;
  const isName = target.name === "VariableName";
  if (!isName && (target.name !== "MemberExpression" || target.lastChild?.name !== "PropertyName")) return null;

  const match = TYPE_COMMENT.exec(state.sliceDoc(comment.from, comment.to));
  const type = match?.[1]!.trim();
  if (!match || !type || /^ignore\b/.test(type)) return null;
  const scope = scopeOf(statement);
  if (!scope) return null;
  if (isName) {
    // `global x` and `x: int = 1` in one scope is a syntax error.
    if (declaredGlobal(scope, state.doc, state.sliceDoc(target.from, target.to))) return null;
    if (becomesField(state, scope, value)) return null;
  }

  // The annotations of a function's variables never run.
  const lowest = scope.name === "FunctionDefinition" ? 99 : minor;
  const annotation = evaluatedAnnotation(
    state,
    scope,
    target.from,
    type,
    lowest,
    state.sliceDoc(target.from, target.to),
  );
  if (annotation === null) return null;
  const spaceBefore = assign.from === target.to ? " " : "";
  const spaceAfter = assign.to === value.from ? " " : "";
  const rest = match[2];
  // Before Python 3.8, `x: T = 1, 2` is a syntax error.
  const tuple = !!statement.getChild(",");
  return [
    { from: target.to, insert: `: ${annotation}${spaceBefore}` },
    { from: assign.to, insert: spaceAfter },
    ...(tuple
      ? [
          { from: value.from, insert: "(" },
          { from: statement.to, insert: ")" },
        ]
      : []),
    rest ? { from: comment.from, to: comment.to - rest.length } : { from: statement.to, to: comment.to },
  ];
}

export async function pythonTypeCommentIntentions(
  view: EditorView,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return [];
  if (!convertAt(state, state.selection.main.head, 99)) return [];
  // A stub is never run.
  const minor = doc.path.endsWith(".pyi") ? 99 : await annotationMinor(syntaxTree(state), state.doc, doc.path);
  if (signal.aborted || view.state.doc !== state.doc) return [];
  if (!convertAt(state, state.selection.main.head, minor)) return [];
  return [
    {
      id: "python.typeCommentToAnnotation",
      label: tx`Convert to variable annotation`,
      icon: "bulb",
      run: () => {
        const changes = convertAt(view.state, view.state.selection.main.head, minor);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
