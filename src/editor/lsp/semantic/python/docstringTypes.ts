/**
 * Turns the parameter and return types a function's docstring declares (reStructuredText, Epytext,
 * Google or NumPy format) into annotations of its signature, so type checkers that read annotations
 * see them (PyCharm's own type engine reads docstring types; external engines such as Pyrefly,
 * Pyright and ty read type hints). No language server is needed.
 */
import type { ChangeSpec, EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { stringExpression } from "./docstring";
import { pythonSyntax } from "./syntax";
import { evaluatedAnnotation } from "./typeComment";
import { annotationMinor, scopeOf } from "./typeHints";

interface DocTypes {
  params: Map<string, string>;
  returns: string | null;
}

interface ParamSlot {
  name: string;
  to: number;
  starred: boolean;
  annotated: boolean;
  assign: SyntaxNode | null;
  value: SyntaxNode | null;
}

const TYPE_CHARS = /^[\p{L}\p{N}_.[\]()|,'"*<>\-\s]+$/u;
const isWordChar = (char: string) => /[\p{L}\p{N}_]/u.test(char);

/**
 * A type expression from a docstring, trimmed and with a trailing `, optional` stripped, or null
 * when it is empty or does not look like a type: `int | None`, `list[str]` and `'A'` pass, while
 * prose such as `int or None` or `the width of the rectangle` does not.
 */
function docstringType(raw: string): string | null {
  const type = raw
    .trim()
    .replace(/,\s*optional\s*$/i, "")
    .trim();
  if (!type || type.length > 200 || /[\r\n]/.test(type) || !TYPE_CHARS.test(type)) return null;
  const stack: string[] = [];
  let word = false;
  for (let i = 0; i < type.length;) {
    const char = type[i]!;
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      if (word) return null;
      const close = type.indexOf(char, i + 1);
      if (close <= i + 1) return null;
      i = close + 1;
      word = true;
      continue;
    }
    if (isWordChar(char)) {
      if (word) return null;
      while (i < type.length && isWordChar(type[i]!)) i++;
      word = true;
      continue;
    }
    if (char === "(" || char === "[") {
      stack.push(char === "(" ? ")" : "]");
      word = false;
      i++;
      continue;
    }
    if (char === ")" || char === "]") {
      if (stack.pop() !== char) return null;
      word = true;
      i++;
      continue;
    }
    if (char === "," || char === "|" || char === "*" || char === ".") {
      // A comma or star outside brackets would split the signature or read as an unpacking.
      if (!stack.length && (char === "," || char === "*")) return null;
      word = false;
      i++;
      continue;
    }
    return null;
  }
  return stack.length || /^[|,.]/.test(type) || /[|,.]$/.test(type) ? null : type;
}

function addParam(types: DocTypes, name: string, raw: string): void {
  if (types.params.has(name)) return;
  const type = docstringType(raw);
  if (type) types.params.set(name, type);
}

function addReturn(types: DocTypes, raw: string): void {
  if (types.returns !== null) return;
  const type = docstringType(raw);
  if (type) types.returns = type;
}

const REST_PARAM = /^[ \t]*:(?:parameter|param|argument|arg|keyword|key)[ \t]+([^:]+?)[ \t]*:/;
const REST_TYPE = /^[ \t]*:type[ \t]+([A-Za-z_]\w*)[ \t]*:[ \t]*(.*)$/;
const REST_RTYPE = /^[ \t]*:rtype[ \t]*:[ \t]*(.*)$/;
const EPYTEXT_PARAM = /^[ \t]*@param[ \t]+([^:]+?)[ \t]*:/;
const EPYTEXT_TYPE = /^[ \t]*@type[ \t]+([A-Za-z_]\w*)[ \t]*:[ \t]*(.*)$/;
const EPYTEXT_RTYPE = /^[ \t]*@rtype[ \t]*:[ \t]*(.*)$/;

/** The trailing parameter name and optional leading inline type of a tagged entry. */
function splitTypeName(content: string): { name: string; type: string | null } | null {
  const match = /^(?:(.+?)\s+)?([A-Za-z_]\w*)$/.exec(content.trim());
  if (!match) return null;
  return { name: match[2]!, type: match[1] ?? null };
}

/** reStructuredText `:type` / `:param TYPE NAME` / `:rtype` and Epytext `@` tags. */
function taggedTypes(lines: string[], types: DocTypes): void {
  for (const line of lines) {
    const restType = REST_TYPE.exec(line);
    if (restType) {
      addParam(types, restType[1]!, restType[2]!);
      continue;
    }
    const restParam = REST_PARAM.exec(line);
    if (restParam) {
      const entry = splitTypeName(restParam[1]!);
      if (entry?.type) addParam(types, entry.name, entry.type);
      continue;
    }
    const restReturn = REST_RTYPE.exec(line);
    if (restReturn) {
      addReturn(types, restReturn[1]!);
      continue;
    }
    const epyType = EPYTEXT_TYPE.exec(line);
    if (epyType) {
      addParam(types, epyType[1]!, epyType[2]!);
      continue;
    }
    const epyParam = EPYTEXT_PARAM.exec(line);
    if (epyParam) {
      const entry = splitTypeName(epyParam[1]!);
      if (entry?.type) addParam(types, entry.name, entry.type);
      continue;
    }
    const epyReturn = EPYTEXT_RTYPE.exec(line);
    if (epyReturn) addReturn(types, epyReturn[1]!);
  }
}

const GOOGLE_PARAM_SECTIONS = new Set([
  "args",
  "arguments",
  "parameters",
  "params",
  "other parameters",
  "keyword args",
  "keyword arguments",
]);
const GOOGLE_RETURN_SECTIONS = new Set(["returns", "return"]);
const GOOGLE_HEADER = /^([ \t]*)([A-Za-z][\w ]*?):[ \t]*$/;

const indentLength = (line: string) => /^[ \t]*/.exec(line)![0].length;

/** `name (TYPE): …` at the start of a Google docstring entry. */
function googleNamedEntry(content: string): { name: string; type: string | null } | null {
  const match = /^([A-Za-z_]\w*)[ \t]*\(/.exec(content);
  if (!match) return null;
  const open = match[0].length - 1;
  let depth = 0;
  let close = -1;
  for (let i = open; i < content.length; i++) {
    if (content[i] === "(") depth++;
    else if (content[i] === ")" && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0 || !/^[ \t]*:/.test(content.slice(close + 1))) return null;
  return { name: match[1]!, type: content.slice(open + 1, close).trim() || null };
}

/** Google sections: `Args:` entries `name (TYPE): …` and `Returns:` entries `TYPE: …` or `name (TYPE): …`. */
function googleTypes(lines: string[], types: DocTypes): void {
  let section: { kind: "params" | "returns"; headerIndent: number; entryIndent: number | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const header = GOOGLE_HEADER.exec(line);
    if (header) {
      const headerIndent = header[1]!.length;
      const name = header[2]!.trim().toLowerCase();
      let next = i + 1;
      while (next < lines.length && !lines[next]!.trim()) next++;
      const kind = GOOGLE_PARAM_SECTIONS.has(name) ? "params" : GOOGLE_RETURN_SECTIONS.has(name) ? "returns" : null;
      if (kind && next < lines.length && indentLength(lines[next]!) > headerIndent) {
        section = { kind, headerIndent, entryIndent: null };
        continue;
      }
    }
    if (!section) continue;
    const indent = indentLength(line);
    if (indent <= section.headerIndent) {
      section = null;
      continue;
    }
    const entryIndent = section.entryIndent ?? indent;
    section.entryIndent = entryIndent;
    if (indent !== entryIndent) continue;
    const content = line.slice(indent);
    if (section.kind === "params") {
      const entry = googleNamedEntry(content);
      if (entry?.type) addParam(types, entry.name, entry.type);
      continue;
    }
    const named = googleNamedEntry(content);
    if (named) {
      if (named.type) addReturn(types, named.type);
    } else {
      const colon = content.indexOf(":");
      if (colon > 0) addReturn(types, content.slice(0, colon));
    }
  }
}

const NUMPY_PARAM_SECTIONS = new Set(["parameters", "other parameters"]);
/** Not `Yields`: a generator returns an iterator of that type, not the type. */
const NUMPY_RETURN_SECTIONS = new Set(["returns"]);
const NUMPY_HEADER = /^([ \t]*)([A-Za-z][\w ]*)[ \t]*$/;
const NUMPY_UNDERLINE = /^[ \t]*-{3,}[ \t]*$/;

/** A NumPy `Returns` entry: `TYPE` or `name : TYPE`. */
function numpyReturnType(content: string): string | null {
  const colon = content.indexOf(":");
  if (colon > 0 && /^[A-Za-z_]\w*$/.test(content.slice(0, colon).trim()))
    return docstringType(content.slice(colon + 1));
  return docstringType(content);
}

/** NumPy sections: `Parameters` entries `name : TYPE` and `Returns` entries `TYPE` or `name : TYPE`. */
function numpyTypes(lines: string[], types: DocTypes): void {
  let section: { kind: "params" | "returns"; headerIndent: number; entryIndent: number | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const header = NUMPY_HEADER.exec(line);
    if (header && NUMPY_UNDERLINE.test(lines[i + 1] ?? "")) {
      const name = header[2]!.trim().toLowerCase();
      section = NUMPY_PARAM_SECTIONS.has(name)
        ? { kind: "params", headerIndent: header[1]!.length, entryIndent: null }
        : NUMPY_RETURN_SECTIONS.has(name)
          ? { kind: "returns", headerIndent: header[1]!.length, entryIndent: null }
          : null;
      i++;
      continue;
    }
    if (!section) continue;
    const indent = indentLength(line);
    if (indent < section.headerIndent) {
      section = null;
      continue;
    }
    const entryIndent = section.entryIndent ?? indent;
    section.entryIndent = entryIndent;
    if (indent !== entryIndent) continue;
    const content = line.trimStart();
    if (section.kind === "params") {
      const colon = content.indexOf(":");
      if (colon <= 0) continue;
      const name = content.slice(0, colon).trim();
      if (/^[A-Za-z_]\w*$/.test(name)) addParam(types, name, content.slice(colon + 1));
    } else {
      const type = numpyReturnType(content);
      if (type) addReturn(types, type);
    }
  }
}

function docstringTypes(content: string): DocTypes {
  const lines = content.split(/\r?\n/);
  const types: DocTypes = { params: new Map(), returns: null };
  taggedTypes(lines, types);
  googleTypes(lines, types);
  numpyTypes(lines, types);
  return types;
}

/** The literal content of a docstring `String` node, without its prefix and quotes. */
function docstringText(doc: Text, node: SyntaxNode): string | null {
  const literal = doc.sliceString(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(literal)![0];
  const rest = literal.slice(prefix.length);
  const quote = rest.startsWith('"""') || rest.startsWith("'''") ? rest.slice(0, 3) : rest.slice(0, 1);
  if (quote !== '"""' && quote !== "'''" && quote !== '"' && quote !== "'") return null;
  if (rest.length < quote.length * 2 || !rest.endsWith(quote)) return null;
  return rest.slice(quote.length, rest.length - quote.length);
}

/** The first statement in a function body, with the colon and leading comments skipped. */
function firstBodyStatement(body: SyntaxNode): SyntaxNode | null {
  for (let node = body.firstChild; node; node = node.nextSibling)
    if (node.name !== ":" && node.name !== "Comment") return node;
  return null;
}

/** Whether the function's name, type parameters, parameters or return annotation has a syntax error. */
function headerHasError(fn: SyntaxNode): boolean {
  for (let child = fn.firstChild; child; child = child.nextSibling) {
    if (child.name === "Body" || child.name === "Comment") continue;
    if (hasError(child)) return true;
  }
  return false;
}

/** Parameters in signature order, with whether each one is starred, annotated or defaulted. */
function functionParameters(params: SyntaxNode, doc: Text): ParamSlot[] {
  const slots: ParamSlot[] = [];
  let current: ParamSlot | null = null;
  let starred = false;
  const flush = () => {
    if (current) slots.push(current);
    current = null;
    starred = false;
  };
  for (let child = params.firstChild; child; child = child.nextSibling) {
    if (child.name === ",") {
      flush();
      continue;
    }
    if (child.name === "Comment") continue;
    if (child.name === "*" || child.name === "**") {
      starred = true;
      continue;
    }
    if (!current) {
      if (child.name !== "VariableName") continue;
      current = {
        name: doc.sliceString(child.from, child.to),
        to: child.to,
        starred,
        annotated: false,
        assign: null,
        value: null,
      };
      continue;
    }
    if (child.name === "TypeDef") current.annotated = true;
    else if (child.name === "AssignOp") {
      current.assign = child;
      current.value = child.nextSibling?.name === "Comment" ? null : child.nextSibling;
    }
  }
  flush();
  return slots;
}

/**
 * The edits that copy the docstring's types into `fn`'s signature, or null when there are none to add.
 * `minor` is the lowest Python 3 version of the project: Python before 3.14 evaluates them when it runs the `def`.
 */
function docstringTypesPlan(state: EditorState, fn: SyntaxNode, minor: number): ChangeSpec[] | null {
  const params = fn.getChild("ParamList");
  const body = fn.getChild("Body");
  if (!params || !body) return null;
  const statement = firstBodyStatement(body);
  if (!statement || statement.name !== "ExpressionStatement") return null;
  const expression = statement.firstChild;
  if (!expression || expression.name !== "String" || !stringExpression(expression, state.doc)) return null;
  if (hasError(statement)) return null;
  const content = docstringText(state.doc, expression);
  if (content === null) return null;
  const types = docstringTypes(content);
  if (!types.params.size && !types.returns) return null;

  const scope = scopeOf(fn);
  if (!scope) return null;
  const annotation = (type: string | null | undefined) =>
    type ? evaluatedAnnotation(state, scope, fn.from, type, minor) : null;

  const slots = functionParameters(params, state.doc);
  const first = slots[0];
  const skipFirst = first !== undefined && (first.name === "self" || first.name === "cls");
  const changes: ChangeSpec[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    if (slot.starred || slot.annotated || (i === 0 && skipFirst)) continue;
    const type = annotation(types.params.get(slot.name));
    if (!type) continue;
    if (!slot.assign) {
      changes.push({ from: slot.to, insert: `: ${type}` });
      continue;
    }
    // PEP 8 spaces around `=` once annotated, as `typeComment.ts` does: `x=1` becomes `x: int = 1`.
    const before = slot.assign.from === slot.to ? " " : "";
    changes.push({ from: slot.to, insert: `: ${type}${before}` });
    if (slot.value && slot.assign.to === slot.value.from) changes.push({ from: slot.assign.to, insert: " " });
  }
  const returns = fn.getChild("TypeDef") ? null : annotation(types.returns);
  if (returns) changes.push({ from: params.to, insert: ` -> ${returns}` });
  return changes.length ? changes : null;
}

/** The innermost function whose name contains `pos`, as `docstring.ts` finds it. */
function functionAtCaret(tree: Tree, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (node.name !== "FunctionDefinition") continue;
    const name = node.getChild("VariableName");
    const body = node.getChild("Body");
    if (!name || !body || pos < name.from || pos > name.to) return null;
    return node;
  }
  return null;
}

function planAt(view: EditorView, minor: number, state = view.state): ChangeSpec[] | null {
  const doc = docOf(view);
  const selection = state.selection.main;
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return null;
  const tree = pythonSyntax(state);
  const fn = functionAtCaret(tree, selection.head);
  if (!fn || headerHasError(fn)) return null;
  return docstringTypesPlan(state, fn, minor);
}

/** Copies a function docstring's types into its signature annotations. */
export function pythonDocstringTypeIntentions(view: EditorView): ContributedIntention[] {
  // With the most quotes: what an unknown version can be given, every version can.
  if (!planAt(view, 0)) return [];
  return [
    {
      id: "python.addTypesFromDocstring",
      label: tx`Add type hints from the docstring`,
      icon: "bulb",
      run: async () => {
        const { state } = view;
        const path = docOf(view)?.path;
        if (path === undefined) return;
        // A stub is never run. Of an unknown version, take one that has `list[int]` and `int | None`.
        const minor = path.endsWith(".pyi") ? 99 : (await annotationMinor(pythonSyntax(state), state.doc, path)) || 10;
        if (view.state.doc !== state.doc) return;
        // Re-resolve after the popup was opened: the document may have changed since. The caret may move meanwhile.
        const changes = planAt(view, minor, state);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
