import { indentUnit } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { lspSnippetToPlain } from "../../snippet";
import { missingPropertyFixes, type MissingPlace } from "../missingProperties";
import { childrenOf, MAX_CHARS, objectsOf, type JsonObject } from "./sortProperties";

/** The server marks the name of the property the object is the value of, or without one its `{`. */
function objectAt(objects: readonly JsonObject[], from: number): JsonObject | undefined {
  const around = objects.find((o) => o.from <= from && from < o.to);
  if (!around || around.from === from) return around;
  const named = around.properties.find((p) => p.nameFrom === from);
  return named ? named.children.find((o) => o.from === named.valueFrom) : objectAt(childrenOf(around), from);
}

function placeIn(state: EditorState, from: number): MissingPlace | null {
  const { doc } = state;
  if (doc.length > MAX_CHARS) return null;
  const { text, roots } = objectsOf(doc);
  const object = objectAt(roots, from);
  if (!object) return null;
  const { properties } = object;
  const last = properties.at(-1);
  const unit = state.facet(indentUnit);
  const indentAt = (pos: number) => /^\s*/.exec(doc.lineAt(pos).text)![0];
  const inside = object.from + 1;
  const end = object.to - 1;

  let indent = indentAt(object.from) + unit;
  let edit: Pick<MissingPlace, "from" | "to" | "head" | "lead" | "tail">;
  if (last) {
    const comma = text.slice(last.to, last.tailFrom).includes(",");
    const oneLine = doc.lineAt(object.from).to >= object.to;
    const line = doc.lineAt(last.from);
    if (oneLine) indent = indentAt(object.from);
    else if (!text.slice(line.from, last.from).trim()) indent = indentAt(last.from);
    edit = {
      from: last.to,
      to: last.tailTo,
      head: (comma ? "" : ",") + text.slice(last.to, last.tailTo),
      lead: oneLine ? " " : `\n${indent}`,
      tail: comma ? "," : "",
    };
  } else {
    const comments = text.slice(inside, end).trimEnd();
    edit = {
      from: inside + comments.length,
      to: end,
      head: "",
      lead: `\n${indent}`,
      tail: `\n${indentAt(object.from)}`,
    };
  }
  // Right before a name the server completes that name instead of a property.
  const gaps = [inside, ...properties.filter((p) => text[p.tailFrom - 1] === ",").map((p) => p.tailFrom)];
  return {
    ...edit,
    between: ",",
    has: new Set(properties.map((p) => p.name)),
    ask: gaps.find((pos) => !/["'\w]/.test(text[pos]!)) ?? null,
    snippet(name, completed) {
      const key = JSON.stringify(name).replace(/[\\$}]/g, "\\$&");
      const property = completed?.replace(/,$/, "") ?? key;
      return lspSnippetToPlain(property) === lspSnippetToPlain(key)
        ? `${key}: $1`
        : property.replace(/\n(\t*)/g, (_, tabs: string) => `\n${indent}${unit.repeat(tabs.length)}`);
    },
    emptyValue: "null",
  };
}

export const jsonMissingPropertyFixes = (view: EditorView, from: number, to: number): ContributedIntention[] =>
  missingPropertyFixes(view, from, to, placeIn);
