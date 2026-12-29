import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { language, syntaxTree } from "@codemirror/language";
import type { Text } from "@codemirror/state";
import { NodeWeakMap, type SyntaxNode } from "@lezer/common";
import type { NearestCompletion } from "./completion";

const bindings = new NodeWeakMap<Completion[]>();

/** Only bindings introduced here. Never descend into a neighbouring function or class. */
function declarations(node: SyntaxNode, doc: Text): Completion[] {
  const cached = bindings.get(node);
  if (cached) return cached;
  const found: Completion[] = [];
  const add = (name: SyntaxNode | null, type?: string) => {
    if (name?.name === "VariableName") found.push({ label: doc.sliceString(name.from, name.to), type });
  };
  switch (node.name) {
    case "FunctionDefinition":
    case "ClassDefinition":
      add(node.getChild("VariableName"), node.name === "FunctionDefinition" ? "function" : "class");
      break;
    case "DecoratedStatement":
      if (node.lastChild) return declarations(node.lastChild, doc);
      break;
    case "ImportStatement": {
      // The local tree knows the binding's name. Its kind comes from the server.
      let part: SyntaxNode | null = node.getChild("import");
      let name: SyntaxNode | null = null;
      for (part = part?.nextSibling ?? null; part; part = part.nextSibling) {
        if (part.name === ",") {
          add(name);
          name = null;
        } else if (part.name === "VariableName" && (!name || part.prevSibling?.name === "as")) name = part;
      }
      add(name);
      break;
    }
    case "ParamList":
    case "ForStatement":
    case "AssignStatement":
      for (let part = node.firstChild; part; part = part.nextSibling) {
        if (part.name === "in" || (node.name === "AssignStatement" && part.name === "AssignOp")) break;
        if (part.prevSibling?.name !== "AssignOp") add(part, "variable");
      }
      break;
    default:
      return [];
  }
  bindings.set(node, found);
  return found;
}

const simpleStatements = ["assert", "del", "from", "global", "import", "pass", "raise"];
const statements = ["async", "class", "def", "for", "if", "match", "try", "while", "with"];

/** Reuse the incremental tree. Bound the work even for a module full of assignments. */
export function pythonLocalCompletion(ctx: CompletionContext, wordFrom: number): CompletionResult | null {
  const { state } = ctx;
  let { doc } = state;
  let offset = 0;
  let tree = syntaxTree(state);
  if (tree.topNode.name !== "Script") return null;
  // A jump to the end of a newly opened file can outrun the incremental parser.
  // Parse only nearby complete lines and the prefix at the caret, leaving the rest to CodeMirror.
  if (tree.length < ctx.pos) {
    const parser = state.facet(language)?.parser;
    if (ctx.pos > 4096) offset = doc.lineAt(ctx.pos - 4096).to + 1;
    if (!parser || offset > wordFrom) return null;
    doc = doc.slice(offset, ctx.pos);
    tree = parser.parse(doc.toString());
  }
  const pos = ctx.pos - offset;
  const from = wordFrom - offset;
  const inner = tree.resolveInner(pos, -1);
  const line = doc.lineAt(pos);
  const before = doc.sliceString(Math.max(line.from, from - 256), from);
  if (/\.\s*$|\b(?:class|def|as)\s+$/.test(before)) return null;
  const lineStart = !before.trim();
  const separator = inner.parent?.name === "ExpressionStatement" ? inner.parent.prevSibling?.name : null;
  const statement = lineStart || separator === ":" || separator === ";";
  const names = new Map<string, NearestCompletion>();
  const keywords = new Set(["True", "False", "None", "lambda", "not"]);
  if (lineStart) for (const word of statements) keywords.add(word);
  if (statement) for (const word of simpleStatements) keywords.add(word);
  else if (/[\w\])'"]\s+$/.test(before)) {
    for (const word of ["and", "or", "in", "is", "if", "else"]) keywords.add(word);
  }
  let budget = 512;
  let inFunction = false;
  let boundary = false;
  const collect = (node: SyntaxNode) => {
    for (const item of declarations(node, doc)) {
      if (!names.has(item.label)) names.set(item.label, { ...item, distance: pos - node.from });
    }
  };
  for (let node: SyntaxNode | null = inner; node; node = node.parent) {
    switch (node.name) {
      case "Comment":
      case "String":
      case "FormatString":
      case "PropertyName":
      case "ImportStatement":
      case "ParamList":
      case "MemberExpression":
        return null;
      case "FunctionDefinition": {
        if (!node.getChild("Body") || node.getChild("VariableName")?.from === from) return null;
        if (statement && inFunction) keywords.add("nonlocal");
        if (!boundary) {
          if (statement) {
            keywords.add("return");
            keywords.add("yield");
          }
          if (node.getChild("async")) keywords.add("await");
          else if (inner.prevSibling?.name === "yield") keywords.add("from");
        }
        const params = node.getChild("ParamList");
        if (params) collect(params);
        inFunction = boundary = true;
        break;
      }
      case "ClassDefinition":
        boundary = true;
        break;
      case "ForStatement":
      case "WhileStatement":
        if (!boundary && statement && (node.getChild("else")?.from ?? pos) >= pos) {
          keywords.add("break");
          keywords.add("continue");
        }
        if (node.name === "ForStatement") collect(node);
        break;
    }
    if (node.parent?.name !== "Body" && node.parent?.name !== "Script") continue;
    if (inFunction && node.parent.parent?.name === "ClassDefinition") continue;
    const prev = node.prevSibling;
    if (!lineStart && node.from === from) {
      // A partial keyword can be parsed as a new statement after a recovery node.
      const previous = prev?.type.isError ? prev.prevSibling : prev;
      if (previous && previous.to >= line.from) {
        if (previous.name === "ImportStatement") {
          keywords.add(previous.getChild("import") ? "as" : "import");
        } else if (previous.name === "WithStatement" && previous.getChild("with")) {
          keywords.add("as");
        }
      }
    }
    if (lineStart && prev && node.from === from) {
      if (prev.name === "IfStatement" && !prev.getChild("else")) {
        keywords.add("elif");
        keywords.add("else");
      }
      if ((prev.name === "ForStatement" || prev.name === "WhileStatement") && !prev.getChild("else"))
        keywords.add("else");
      if (prev.name === "TryStatement" && !prev.getChild("finally")) {
        if (!prev.getChild("else")) {
          keywords.add("except");
          if (prev.getChild("except")) keywords.add("else");
        }
        keywords.add("finally");
      }
      if (prev.name === "MatchStatement" && before.length > prev.from - doc.lineAt(prev.from).from)
        keywords.add("case");
    }
    for (let sibling = prev; sibling && budget-- > 0; sibling = sibling.prevSibling) collect(sibling);
  }
  for (const label of keywords) if (!names.has(label)) names.set(label, { label, type: "keyword" });
  return { from: wordFrom, options: [...names.values()], validFor: /^[\p{L}\p{N}_]+$/u };
}
