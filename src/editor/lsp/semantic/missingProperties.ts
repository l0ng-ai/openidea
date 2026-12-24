/**
 * IDEA's "Add missing properties" quick fix for the properties a JSON Schema requires. The JSON and
 * YAML servers report them but offer no fix. A property is added the way the server completes its
 * name in that object: with quotes, the brackets of its type, its default, the properties it requires.
 */
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { forEachDiagnostic } from "@codemirror/lint";
import { Channel } from "@tauri-apps/api/core";
import { whenSynced, type ContributedIntention } from "@/editor/api";
import { commands, nextRequestId, type CompletionItem } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import type { EditorDiagnostic } from "../diagnostics";
import { docOf, lspRequest } from "../lsp";
import { offsetToPos } from "../positions";
import { lspSnippetToPlain, lspSnippetToPlainWithCaret } from "../snippet";

/** yaml-language-server's `"a | b"` stands for either of two properties, so it names none to add. */
const MISSING = /^Missing property "((?:(?! \| ).)+)"\.$/;
const NAMES_SHOWN = 3;

/** Where the properties missing from one object go. */
export interface MissingPlace {
  /** Names the object already has. */
  has: ReadonlySet<string>;
  /** Where in the object the server completes property names; null when it has no such place. */
  ask: number | null;
  /** The text replaced: `head`, then each property after `lead` with `between` in between, then `tail`. */
  from: number;
  to: number;
  head: string;
  lead: string;
  between: string;
  tail: string;
  /** The snippet of a property, from the one the server completes (undefined: it completes none). */
  snippet(name: string, completed: string | undefined): string;
  /** Written for a value the snippet leaves empty. */
  emptyValue: string;
}

export type FindPlace = (state: EditorState, from: number, to: number) => MissingPlace | null;

function completedText(items: readonly CompletionItem[], name: string): string | undefined {
  // Not by label: the JSON server shortens long ones.
  const item = items.find((i) => {
    const text = (i.isSnippet ? lspSnippetToPlain(i.insertText) : i.insertText).replace(/^["']/, "");
    return text.startsWith(name) && /^["']?\s*(:|$)/.test(text.slice(name.length));
  });
  return item && (item.isSnippet ? item.insertText : item.insertText.replace(/[\\$}]/g, "\\$&"));
}

async function addProperties(
  view: EditorView,
  from: number,
  to: number,
  names: string[],
  listedFor: Text,
  find: FindPlace,
) {
  const doc = docOf(view);
  const { state } = view;
  const place = find(state, from, to);
  // The list stays open while the text changes under it: `from` and `names` are for the old one.
  if (!doc || !place || state.doc !== listedFor) return;
  await whenSynced(view);
  let items: readonly CompletionItem[] = [];
  if (place.ask !== null) {
    const pos = offsetToPos(state.doc, place.ask);
    try {
      items = (await lspRequest(() => commands.lspCompletion(nextRequestId(), doc.doc, pos, null, new Channel())))
        .items;
    } catch {
      // The names alone are still worth adding.
    }
  }
  if (view.state.doc !== state.doc) return;
  let insert = place.head;
  let selection: { anchor: number; head: number } | undefined;
  names.forEach((name, i) => {
    insert += (i ? place.between : "") + place.lead;
    const { text, caret } = lspSnippetToPlainWithCaret(place.snippet(name, completedText(items, name)));
    const value = /:\s*$/.test(text) ? place.emptyValue : "";
    const anchor = place.from + insert.length + caret;
    selection ??= { anchor, head: anchor + value.length };
    insert += text + value;
  });
  view.dispatch({
    changes: { from: place.from, to: place.to, insert: insert + place.tail },
    selection,
    scrollIntoView: true,
    userEvent: "input.complete",
  });
  view.focus();
}

/** One fix for each object with missing properties reported at `from..to`. */
export function missingPropertyFixes(
  view: EditorView,
  from: number,
  to: number,
  find: FindPlace,
): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  const objects = new Map<string, { from: number; to: number; names: Set<string> }>();
  forEachDiagnostic(state, (d, start, end) => {
    if (start > to || end < from) return;
    const name = MISSING.exec((d as EditorDiagnostic).problem?.message ?? "")?.[1];
    if (!name) return;
    const key = `${start}:${end}`;
    const object = objects.get(key) ?? { from: start, to: end, names: new Set() };
    objects.set(key, object);
    object.names.add(name);
  });
  return [...objects.values()].flatMap((object) => {
    const has = find(state, object.from, object.to)?.has;
    // The problem stays until the server has checked the text with the property added.
    const names = has ? [...object.names].filter((name) => !has.has(name)) : [];
    if (!names.length) return [];
    const list = names.slice(0, NAMES_SHOWN).map((name) => `'${name}'`);
    const shown = list.join(", ") + (names.length > NAMES_SHOWN ? ", …" : "");
    return {
      id: `schema.addMissingProperties:${object.from}:${object.to}`,
      label: names.length === 1 ? tx`Add missing property ${shown}` : tx`Add missing properties ${shown}`,
      quickFix: true,
      emphasis: true,
      run: () => addProperties(view, object.from, object.to, names, state.doc, find),
    };
  });
}
