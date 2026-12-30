/**
 * PhpStorm's intentions for the shape of statements:
 *
 * - Add braces: `if ($a) foo();` → `if ($a) { foo(); }` for the branch whose header has the caret, in
 *   `if`, `elseif`, `else`, `for`, `foreach`, `while` and `do`; Remove braces does the reverse for a
 *   body with a single statement.
 * - Split into separate declarations: `public $a, $b = 1;` → `public $a;` and `public $b = 1;`, also
 *   for constants, `static` variables and `global`.
 * - Split into separate assignments: `$a = $b = 0;` → `$b = 0;` and `$a = $b;`.
 * - Add 'declare(strict_types=1)' on the `<?php` tag that opens a file without one.
 *
 * Alternative syntax (`if (…):`), comments in the changed code, multi-line strings and incomplete code
 * are left alone. The intentions read only the syntax tree.
 */
import { getIndentUnit, indentString, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { closedCode, codeEnd, continuesAfterTag, holdsCloseTag } from "./closeTag";

interface Rewrite {
  from: number;
  to: number;
  insert: string;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** Errors, comments, or what reindenting would change: strings over several lines and `?>⏎<?php else`. */
function unsafe(node: SyntaxNode, state: EditorState): boolean {
  let found = false;
  node.cursor().iterate(({ name, type, from, to, node: inner }) => {
    if (found) return false;
    if (type.isError || name === "LineComment" || name === "BlockComment") found = true;
    else if (name === "TextInterpolation") found = continuesAfterTag(inner);
    else if (name === "String" || name === "HeredocString") {
      if (state.sliceDoc(from, to).includes("\n")) found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

const lineIndent = (state: EditorState, pos: number) => /^[ \t]*/.exec(state.doc.lineAt(pos).text)![0];

/** `text` with each line after the first moved from `from` to `to` indentation. */
function reindent(text: string, from: string, to: string): string {
  return text
    .split("\n")
    .map((line, i) => {
      if (i === 0 || !line.trim()) return i === 0 ? line : "";
      return line.startsWith(from) ? to + line.slice(from.length) : line;
    })
    .join("\n");
}

const within = (pos: number, from: number, to: number) => pos >= from && pos <= to;

/** One branch of a control-flow statement: `if (…) body`, `else body`, `do body while`. */
interface Branch {
  name: string;
  keyword: SyntaxNode;
  /** The end of the header in front of the body. */
  headerEnd: number;
  body: SyntaxNode;
  /** The keyword that follows the body in the same statement: `elseif`, `else` or `while`. */
  next: SyntaxNode | null;
}

const FOLLOWING = new Set(["elseif", "else", "while"]);

function branchesOf(statement: SyntaxNode): Branch[] {
  const kids = childrenOf(statement);
  const branch = (keyword: SyntaxNode, header: SyntaxNode, body: SyntaxNode | undefined): Branch | null => {
    if (!body) return null;
    const after = body.nextSibling;
    return {
      name: keyword.name,
      keyword,
      headerEnd: header.to,
      body,
      next: after && FOLLOWING.has(after.name) ? after : null,
    };
  };
  const out: (Branch | null)[] = [];
  switch (statement.name) {
    case "IfStatement":
      kids.forEach((kid, i) => {
        if (kid.name === "if" || kid.name === "elseif") {
          if (kids[i + 1]?.name === "ParenthesizedExpression") out.push(branch(kid, kids[i + 1]!, kids[i + 2]));
        } else if (kid.name === "else") out.push(branch(kid, kid, kids[i + 1]));
      });
      break;
    case "ForStatement":
    case "ForeachStatement": {
      const spec = statement.getChild("ForSpec");
      if (spec) out.push(branch(kids[0]!, spec, spec.nextSibling ?? undefined));
      break;
    }
    case "WhileStatement": {
      const condition = statement.getChild("ParenthesizedExpression");
      if (condition) out.push(branch(kids[0]!, condition, condition.nextSibling ?? undefined));
      break;
    }
    case "DoStatement":
      out.push(branch(kids[0]!, kids[0]!, kids[1]));
      break;
  }
  return out.filter((b): b is Branch => !!b);
}

/** The branch whose header has the caret, innermost statement first. */
function branchAt(state: EditorState, pos: number, accept: (branch: Branch) => boolean): Branch | null {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    for (const branch of branchesOf(node))
      if (within(pos, branch.keyword.from, branch.headerEnd) && accept(branch)) return branch;
  }
  return null;
}

const bodyOf = (block: SyntaxNode) => childrenOf(block).filter((c) => c.name !== "{" && c.name !== "}");

/** `if ($a) foo();` → `if ($a) {\n    foo();\n}`. */
function addBraces(state: EditorState, pos: number): (Rewrite & { name: string }) | null {
  const branch = branchAt(state, pos, (b) => b.body.name !== "Block");
  if (!branch) return null;
  const { body, keyword, headerEnd } = branch;
  // `else if` is Split 'else-if'; `:` bodies are alternative syntax; `while ($a);` has no statement.
  if (body.name === "ColonBlock" || body.name === "EmptyStatement") return null;
  if (keyword.name === "else" && body.name === "IfStatement") return null;
  if (!body.name.endsWith("Statement") || unsafe(body, state) || continuesAfterTag(body)) return null;
  if (state.sliceDoc(headerEnd, body.from).trim()) return null;
  const indent = lineIndent(state, keyword.from);
  const unit = indentString(state, getIndentUnit(state));
  const text = reindent(closedCode(state, body), lineIndent(state, body.from), indent + unit);
  const insert = ` {\n${indent}${unit}${text}\n${indent}}`;
  if (branch.next && state.sliceDoc(body.to, branch.next.from).trim()) return null;
  return { from: headerEnd, to: codeEnd(body), insert, name: keyword.name };
}

/** An `if`, also as the body of loops without braces, which would take an `else` that follows. */
function endsWithIf(statement: SyntaxNode): boolean {
  if (statement.name === "IfStatement") return true;
  if (statement.name === "DoStatement") return false;
  const body = branchesOf(statement).at(-1)?.body;
  return !!body && endsWithIf(body);
}

/** `if ($a) {\n    foo();\n}` → `if ($a)\n    foo();`. */
function removeBraces(state: EditorState, pos: number): (Rewrite & { name: string }) | null {
  const branch = branchAt(state, pos, (b) => b.body.name === "Block");
  if (!branch) return null;
  const { body, keyword, headerEnd, next } = branch;
  const inside = bodyOf(body);
  const statement = inside[0];
  if (inside.length !== 1 || !statement!.name.endsWith("Statement") || statement!.name === "DeclareStatement")
    return null;
  // `{ if ($b) x(); ?>…<?php }`: without the braces the HTML would no longer depend on this statement.
  if (holdsCloseTag(statement!)) return null;
  // `if ($a) { if ($b) x(); } else y();`: without the braces the `else` would belong to the inner `if`.
  if (next && next.name !== "while" && endsWithIf(statement!)) return null;
  if (unsafe(body, state) || state.sliceDoc(headerEnd, body.from).trim()) return null;
  const indent = lineIndent(state, keyword.from);
  const unit = indentString(state, getIndentUnit(state));
  const text = reindent(
    state.sliceDoc(statement!.from, statement!.to),
    lineIndent(state, statement!.from),
    indent + unit,
  );
  const insert = `\n${indent}${unit}${text}`;
  if (next) {
    if (state.sliceDoc(body.to, next.from).trim()) return null;
    return { from: headerEnd, to: next.from, insert: `${insert}\n${indent}`, name: keyword.name };
  }
  return { from: headerEnd, to: body.to, insert, name: keyword.name };
}

/** Places where one statement can become several. */
const STATEMENT_LISTS = new Set(["Template", "Block", "ColonBlock", "CaseStatement", "DefaultStatement"]);
const DECLARATIONS = new Set([
  "PropertyDeclaration",
  "ConstDeclaration",
  "FunctionStaticDeclaration",
  "GlobalDeclaration",
]);
const SCOPES = new Set(["Block", "DeclarationList", "ArrowFunction", "FunctionExpression", "ClassDeclaration"]);

function enclosing(state: EditorState, pos: number, names: Set<string>): SyntaxNode | null {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (names.has(node.name)) return node;
    if (SCOPES.has(node.name)) return null;
  }
  return null;
}

/** `public $a, $b = 1;` → `public $a;\npublic $b = 1;`. */
function splitDeclaration(state: EditorState, pos: number): Rewrite | null {
  const declaration = enclosing(state, pos, DECLARATIONS);
  if (!declaration || unsafe(declaration, state)) return null;
  const parent = declaration.parent?.name;
  if (parent !== "DeclarationList" && !STATEMENT_LISTS.has(parent ?? "")) return null;
  const itemName = declaration.name === "GlobalDeclaration" ? "VariableName" : "VariableDeclarator";
  const items = declaration.getChildren(itemName);
  if (items.length < 2) return null;
  const prefix = state.sliceDoc(declaration.from, items[0]!.from);
  const suffix = state.sliceDoc(items.at(-1)!.to, declaration.to).trim();
  const indent = lineIndent(state, declaration.from);
  const insert =
    items.map((item) => prefix + state.sliceDoc(item.from, item.to)).join(`${suffix || ";"}\n${indent}`) + suffix;
  return { from: declaration.from, to: declaration.to, insert };
}

/** `$a = $b = 0;` → `$b = 0;\n$a = $b;`: each target but the outermost must be a plain variable. */
function splitAssignment(state: EditorState, pos: number): Rewrite | null {
  const statement = enclosing(state, pos, new Set(["ExpressionStatement"]));
  if (!statement || !STATEMENT_LISTS.has(statement.parent?.name ?? "") || unsafe(statement, state)) return null;
  const chain: SyntaxNode[] = [];
  let value: SyntaxNode | null = statement.firstChild;
  while (value?.name === "AssignmentExpression") {
    const [target, op, next, ...rest] = childrenOf(value);
    if (!target || !op || !next || rest.length || state.sliceDoc(op.from, op.to) !== "=") return null;
    chain.push(target);
    value = next;
  }
  if (chain.length < 2 || !value || chain.slice(1).some((t) => t.name !== "VariableName")) return null;
  const end = state.sliceDoc(statement.firstChild!.to, statement.to).trim();
  if (end !== ";") return null;
  const indent = lineIndent(state, statement.from);
  const text = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const lines = [`${text(chain.at(-1)!)} = ${text(value)};`];
  for (let i = chain.length - 2; i >= 0; i--) lines.push(`${text(chain[i]!)} = ${text(chain[i + 1]!)};`);
  return { from: statement.from, to: statement.to, insert: lines.join(`\n${indent}`) };
}

/** `declare(strict_types=1);` after the `<?php` that opens the file, with the caret on that tag. */
function addStrictTypes(state: EditorState, pos: number): Rewrite | null {
  const tree = syntaxTree(state);
  const open = tree.topNode.firstChild?.firstChild;
  if (open?.name !== "PhpOpen" || open.from !== 0 || pos > open.to) return null;
  if (state.sliceDoc(0, open.to).toLowerCase() !== "<?php") return null;
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.type.isError) return null;
    if (node.name !== "DeclareStatement") continue;
    const name = node.getChild("Name");
    if (name && state.sliceDoc(name.from, name.to).toLowerCase() === "strict_types") return null;
  }
  const after = state.sliceDoc(open.to, open.to + 1);
  return { from: open.to, to: open.to, insert: `\n\ndeclare(strict_types=1);${after === "\n" ? "" : "\n"}` };
}

type Finder = (state: EditorState, pos: number) => Rewrite | null;

function intention(view: EditorView, id: string, label: string, find: Finder): ContributedIntention[] {
  const { state } = view;
  if (!find(state, state.selection.main.head)) return [];
  return [
    {
      id,
      label,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const caret = view.state.selection.main.head;
        const edit = find(view.state, caret);
        if (!edit) return;
        view.dispatch({
          changes: { from: edit.from, to: edit.to, insert: edit.insert },
          selection: { anchor: Math.min(caret, edit.from + edit.insert.length) },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}

export function phpStatementIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const head = state.selection.main.head;
  const add = addBraces(state, head);
  const remove = removeBraces(state, head);
  const braces: ContributedIntention[] = [];
  if (add) {
    const name = add.name;
    braces.push(...intention(view, "php.addBraces", tx`Add braces to '${name}' statement`, addBraces));
  }
  if (remove) {
    const name = remove.name;
    braces.push(...intention(view, "php.removeBraces", tx`Remove braces from '${name}' statement`, removeBraces));
  }
  return [
    ...braces,
    ...intention(view, "php.splitDeclaration", tx("Split into separate declarations"), splitDeclaration),
    ...intention(view, "php.splitAssignment", tx("Split into separate assignments"), splitAssignment),
    ...intention(view, "php.addStrictTypes", tx("Add 'declare(strict_types=1)'"), addStrictTypes),
  ];
}
