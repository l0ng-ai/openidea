import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import type { TextEdit } from "@/bindings";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { identifierCase, toIdentifierCase } from "@/editor/core/model/identifierCase";
import { goTagRenameMode, setGoTagRenameMode } from "@/platform/goTagRename";
import { tx } from "@/platform/i18n";
import { commands, IpcError, isCancelled } from "@/platform/ipc";
import { samePath } from "@/platform/project";
import { ask } from "@/workbench/messages";
import { readFileLines } from "../../files";
import { docOf, lspRequest } from "../../lsp";
import { parseSliced } from "../../markdown";
import { comparePos, offsetsToRange, posToOffset, rangeContains } from "../../positions";
import type { RelatedRename, RenameContext } from "../languages";
import { isComplete, NAME_KEYS, namesForKey, tagPairs } from "./tagStyle";

/** Only a spelling derived from the field follows it. Preserve aliases and initialisms. */
function renamed(oldName: string, newName: string, value: string): string | null {
  if (!value || value === "-") return null;
  if (value === oldName) return newName;
  const style = identifierCase(value);
  if (!style) return null;
  const styled = (name: string) => toIdentifierCase(name, style);
  if (styled(oldName) === value) return styled(newName);
  // UserID may be written userId as well as userID.
  const folded = (name: string) => styled(toIdentifierCase(name, "snake"));
  if (folded(oldName) === value) return folded(newName);
  return null;
}

function planTags(doc: Text, tree: Tree, at: number, oldName: string, newName: string) {
  const name = tree.resolveInner(at, 1);
  const field = name.parent;
  const body = field?.parent;
  if (
    name.name !== "FieldName" ||
    name.from !== at ||
    doc.sliceString(at, name.to) !== oldName ||
    field?.name !== "FieldDecl" ||
    field.getChildren("FieldName").length !== 1 ||
    body?.name !== "StructBody" ||
    !isComplete(body)
  )
    return null;
  const literal = field.getChild("String");
  if (!literal) return null;
  const raw = doc.sliceString(literal.from, literal.to);
  if (!raw.startsWith("`") || !raw.endsWith("`") || raw.includes("\\") || raw.includes("\n")) return null;
  const pairs = tagPairs(raw, literal.from);
  if (
    pairs.at(-1)?.to !== literal.to - 1 ||
    pairs.some((p, i) => i > 0 && p.from === pairs[i - 1]!.to) ||
    new Set(pairs.map((p) => p.key)).size !== pairs.length
  )
    return null;
  const edits: TextEdit[] = [];
  const details: string[] = [];
  let conflict: string | undefined;
  for (const { key, name, nameFrom, options, from } of pairs) {
    if (!NAME_KEYS.has(key)) continue;
    const next = renamed(oldName, newName, name);
    if (!next || next === name) continue;
    const names = namesForKey(doc, body, key);
    // reflect.StructTag unquotes Go escapes. A different spelling can still collide on the wire.
    if (!names || names.names.some((pair) => pair.name.includes("\\"))) continue;
    if (names.implicit.has(next) || names.names.some((t) => t.from !== from && t.name === next))
      conflict ??= tx`Another field already uses ${key} name '${next}'`;
    edits.push({ range: offsetsToRange(doc, nameFrom, nameFrom + name.length), new_text: next });
    details.push(`${key}:"${name}${options}" → "${next}${options}"`);
  }
  return edits.length ? { edits, details, conflict, raw } : null;
}

export async function renameGoTags({
  view,
  pos,
  oldName,
  newName,
  edit,
  request,
  current,
}: RenameContext): Promise<RelatedRename | null> {
  const mode = goTagRenameMode();
  const ctx = docOf(view);
  if (mode === "keep" || !ctx || ctx.readOnly || !current()) return null;
  const { state } = view;
  const declaration = (path: string, at: typeof pos) => {
    const matches = edit.files.filter((f) => f.kind === "edit" && samePath(f.path, path));
    const file = matches[0];
    if (matches.length !== 1 || file?.kind !== "edit") return null;
    const change = file.edits.find(
      (e) =>
        e.new_text === newName &&
        rangeContains(e.range, at) &&
        e.range.start.line === e.range.end.line &&
        e.range.end.col - e.range.start.col === oldName.length,
    );
    return change && { file, start: change.range.start };
  };
  let target = declaration(ctx.path, pos);
  if (!target) return null;
  const offset = posToOffset(state.doc, target.start);
  const local = syntaxTree(state).resolveInner(offset, 1);
  if (local.name !== "FieldName" || local.parent?.name !== "FieldDecl") {
    if (
      syntaxTreeAvailable(state, offset + oldName.length) &&
      syntaxTree(state).topNode.name === "SourceFile" &&
      local.parent?.name !== "SelectorExpr" &&
      local.parent?.name !== "Key"
    )
      return null;
    // A selector or a keyed literal: never infer the target by matching names in other files.
    try {
      const [definitions] = await lspRequest(() => commands.lspGotos(request, ctx.doc, "definition", [pos]), current);
      const definition = definitions?.[0];
      if (!current() || !definition || definitions?.length !== 1) return null;
      target = declaration(definition.path, definition.range.start);
      if (!target || comparePos(target.start, definition.range.start)) return null;
    } catch (e) {
      if (isCancelled(e)) throw e;
      return null;
    }
  }
  const { file, start } = target;
  const path = file.path;
  const here = samePath(ctx.path, path);
  const lines = here ? null : await readFileLines(path);
  if ((!here && !lines) || !current()) return null;
  const doc = lines ? Text.of(lines) : state.doc;
  const desc = findLanguageDescription("Go", path);
  const parser = desc && (await loadSupport(desc))?.language.parser;
  if (!parser || !current()) return null;
  const tree =
    here && syntaxTreeAvailable(state, doc.length) && syntaxTree(state).topNode.name === "SourceFile"
      ? syntaxTree(state)
      : await parseSliced(parser, doc.toString(), current);
  if (!tree || !current()) return null;
  const plan = planTags(doc, tree, posToOffset(doc, start), oldName, newName);
  if (!plan) return null;
  let remember: (() => void) | undefined;
  if (mode === "ask") {
    const tag = plan.raw;
    const { button, checked } = await ask({
      title: "Rename",
      body: tx`Rename the tag ${tag} as well?`,
      buttons: [
        { id: "rename", label: "Rename a tag", primary: true },
        { id: "keep", label: "Do not rename tag" },
      ],
      checkbox: "Do not ask again",
    });
    if (button !== "rename" && button !== "keep") throw new IpcError({ kind: "cancelled", message: "cancelled" });
    if (checked) remember = () => setGoTagRenameMode(button);
    if (button === "keep") return { edit, path, details: [], remember };
  }
  if (plan.conflict) throw new Error(plan.conflict);
  const edits = [...file.edits];
  for (const addition of plan.edits) {
    const range = addition.range;
    const overlap = edits.find(
      (e) => comparePos(e.range.start, range.end) < 0 && comparePos(range.start, e.range.end) < 0,
    );
    if (!overlap) edits.push(addition);
    else if (
      overlap.new_text !== addition.new_text ||
      comparePos(overlap.range.start, range.start) ||
      comparePos(overlap.range.end, range.end)
    )
      throw new Error(tx("The file changed; rename cancelled"));
  }
  return {
    path,
    details: plan.details,
    remember,
    edit: { ...edit, files: edit.files.map((f) => (f === file ? { ...file, edits } : f)) },
  };
}
