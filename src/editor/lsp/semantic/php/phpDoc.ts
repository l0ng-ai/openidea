/**
 * PhpStorm's Add PHPDoc and Update PHPDoc for a function or method: a new doc comment lists the
 * parameters and return type, and an existing one gets the `@param` lines of the current signature,
 * in its order, keeping the text of the ones it already has.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { phpDocTags } from "@/editor/core/cm/docComment";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

const DECLARATIONS = new Set(["FunctionDefinition", "MethodDeclaration"]);

/** The function or method whose header (or doc comment) holds `pos`, with that doc comment. */
function declarationAt(state: EditorState, pos: number): { decl: SyntaxNode; doc: SyntaxNode | null } | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    if (node.name === "BlockComment") {
      const next = node.nextSibling;
      if (next && DECLARATIONS.has(next.name) && state.sliceDoc(node.from, node.from + 3) === "/**")
        return { decl: next, doc: node };
      continue;
    }
    for (; node; node = node.parent) {
      if (!DECLARATIONS.has(node.name)) continue;
      const body = node.getChild("Block");
      if (body && pos > body.from) return null;
      const prev = node.prevSibling;
      const doc = prev?.name === "BlockComment" && state.sliceDoc(prev.from, prev.from + 3) === "/**" ? prev : null;
      return { decl: node, doc };
    }
  }
  return null;
}

/** The parameter a `@param` line documents, without `&` or `...`. */
function paramName(tag: string): string | null {
  const m = /^@param\b[^$]*?(?:\.\.\.)?&?(\$\w+)/.exec(tag);
  return m ? m[1]! : null;
}

const nameOf = (tag: string) => (tag.startsWith("@param") ? paramName(tag) : null);

interface Block {
  /** The tag's lines as they are in the document. */
  lines: string[];
  tag: string;
}

/** A multi-line doc comment split into the lines before its tags and one block per tag. */
function parse(text: string): { head: string[]; blocks: Block[]; last: string; prefix: string | null } | null {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2 || lines[0]!.trim() !== "/**" || lines[lines.length - 1]!.trim() !== "*/") return null;
  const head: string[] = [];
  const blocks: Block[] = [];
  let prefix: string | null = null;
  for (const line of lines.slice(1, -1)) {
    const m = /^(\s*\*\s?)(.*)$/.exec(line);
    if (!m) return null;
    prefix ??= m[1]!.endsWith(" ") ? m[1]! : `${m[1]} `;
    const content = m[2]!.trim();
    if (content.startsWith("@")) blocks.push({ lines: [line], tag: content });
    else if (blocks.length && content) blocks[blocks.length - 1]!.lines.push(line);
    else if (blocks.length) blocks.push({ lines: [line], tag: "" });
    else head.push(line);
  }
  return { head: [lines[0]!, ...head], blocks, last: lines[lines.length - 1]!, prefix };
}

/** The doc comment of `text` with the tags `wanted` for the signature, or null when nothing changes. */
export function updatedPhpDoc(text: string, wanted: string[], indent: string): string | null {
  const doc = parse(text);
  if (!doc) return null;
  const prefix = doc.prefix ?? `${indent} * `;
  const params = wanted.filter((t) => t.startsWith("@param"));
  const returns = wanted.find((t) => t.startsWith("@return"));
  const existing = new Map<string, Block>();
  for (const b of doc.blocks) {
    const name = nameOf(b.tag);
    if (name && !existing.has(name)) existing.set(name, b);
  }
  const newParams: Block[] = params.map((tag) => {
    const name = paramName(tag)!;
    return existing.get(name) ?? { lines: [prefix + tag], tag };
  });
  const others = doc.blocks.filter((b) => !b.tag.startsWith("@param"));
  // Blank lines at the end stay at the end.
  let end = others.length;
  while (end > 0 && !others[end - 1]!.tag) end--;
  // Parameters go where the first one was, else before @return / @throws, else last.
  const first = doc.blocks.findIndex((b) => b.tag.startsWith("@param"));
  let at =
    first >= 0
      ? doc.blocks.slice(0, first).filter((b) => !b.tag.startsWith("@param")).length
      : others.findIndex((b) => /^@(return|throws)\b/.test(b.tag));
  if (at < 0) at = end;
  const blocks = [...others.slice(0, at), ...newParams, ...others.slice(at)];
  if (returns && !blocks.some((b) => /^@return\b/.test(b.tag))) {
    const afterParams = at + newParams.length;
    blocks.splice(newParams.length ? afterParams : at, 0, { lines: [prefix + returns], tag: returns });
  }
  const same =
    blocks.length === doc.blocks.length &&
    blocks.every((b, i) => b.lines.join("\n") === doc.blocks[i]!.lines.join("\n"));
  if (same) return null;
  const br = /\r\n/.test(text) ? "\r\n" : "\n";
  return [...doc.head, ...blocks.flatMap((b) => b.lines), doc.last].join(br);
}

/** `caret` null keeps the caret where it is. */
type Edit = { changes: ChangeSpec; caret: number | null };

/** Add PHPDoc: a doc comment above the declaration, the caret on its summary line. */
export function addPhpDocChanges(state: EditorState, pos: number): Edit | null {
  const found = declarationAt(state, pos);
  if (!found || found.doc) return null;
  const { decl } = found;
  const line = state.doc.lineAt(decl.from);
  if (state.sliceDoc(line.from, decl.from).trim()) return null;
  const indent = /^[ \t]*/.exec(line.text)![0];
  const br = state.lineBreak;
  const tags = phpDocTags(state.sliceDoc(decl.from, decl.to));
  const summary = `${indent}/**${br}${indent} * `;
  const insert = summary + tags.map((t) => `${br}${indent} * ${t}`).join("") + `${br}${indent} */${br}`;
  return { changes: { from: line.from, insert }, caret: line.from + summary.length };
}

/** Update PHPDoc: the declaration's doc comment with the `@param` and `@return` lines of its signature. */
export function updatePhpDocChanges(state: EditorState, pos: number): Edit | null {
  const found = declarationAt(state, pos);
  if (!found?.doc) return null;
  const { decl, doc } = found;
  const indent = /^[ \t]*/.exec(state.doc.lineAt(doc.from).text)![0];
  const updated = updatedPhpDoc(
    state.sliceDoc(doc.from, doc.to),
    phpDocTags(state.sliceDoc(decl.from, decl.to)),
    indent,
  );
  if (updated === null) return null;
  // Only the lines that differ change, so a caret in the comment stays on its text.
  const old = state.sliceDoc(doc.from, doc.to);
  let start = 0;
  while (start < old.length && start < updated.length && old[start] === updated[start]) start++;
  start = old.lastIndexOf("\n", start - 1) + 1;
  let end = 0;
  while (
    end < old.length - start &&
    end < updated.length - start &&
    old[old.length - 1 - end] === updated[updated.length - 1 - end]
  )
    end++;
  const changes = { from: doc.from + start, to: doc.to - end, insert: updated.slice(start, updated.length - end) };
  return { changes, caret: null };
}

export function phpDocIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const pos = state.selection.main.head;
  const entries: [string, string, typeof addPhpDocChanges][] = [
    ["php.addPhpDoc", tx("Add PHPDoc"), addPhpDocChanges],
    ["php.updatePhpDoc", tx("Update PHPDoc"), updatePhpDocChanges],
  ];
  return entries
    .filter(([, , changes]) => changes(state, pos))
    .map(([id, label, changes]) => ({
      id,
      label,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const head = view.state.selection.main.head;
        const edit = changes(view.state, head);
        if (!edit) return;
        const set = view.state.changes(edit.changes);
        view.dispatch({
          changes: set,
          selection: { anchor: edit.caret ?? set.mapPos(head, 1) },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    }));
}
