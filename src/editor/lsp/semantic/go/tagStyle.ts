/**
 * GoLand's Change field name style in tags: rewrites the names a struct's field tags give under
 * the key at the caret (`json:"user_id"`) as `userId`, `UserId` or `user-id`.
 */
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { toIdentifierCase, wordSpan, type IdentifierCase } from "@/editor/core/model/identifierCase";
import { tx } from "@/platform/i18n";
import { caretAnchor, openPopup } from "../../popupStore";

/** Keys whose value starts with a name; others hold rules or types (`validate:"required"`). */
export const NAME_KEYS = new Set(
  (
    "json yaml xml toml bson cbor msgpack codec csv ini hcl plist avro parquet " +
    "db dynamodbav firestore datastore bigquery spanner ch redis " +
    "form query schema url uri path param header env mapstructure koanf"
  ).split(" "),
);

const STYLES: readonly { style: IdentifierCase; label: string }[] = [
  { style: "camel", label: "camelCase" },
  { style: "pascal", label: "PascalCase" },
  { style: "snake", label: "snake_case" },
  { style: "kebab", label: "kebab-case" },
];

/** Options of a tag without a name that leave the field its default one (unlike `,inline` or `,chardata`). */
const NAMED_BY_DEFAULT = /^(?:,(?:omitempty|omitzero|string|attr))*$/;

/** A `key:"name,option"` pair of a raw string tag. */
interface TagPair {
  key: string;
  from: number;
  to: number;
  name: string;
  nameFrom: number;
  options: string;
}

/** The pairs of the raw tag literal `text` at `offset`, read like `reflect.StructTag`: up to the first malformed one. */
export function tagPairs(text: string, offset: number): TagPair[] {
  const out: TagPair[] = [];
  const pair = / *([^\p{Cc} ":]+):"((?:[^"\\]|\\[^])*)"/uy;
  pair.lastIndex = 1;
  for (let m = pair.exec(text); m; m = pair.exec(text)) {
    const [, key = "", value = ""] = m;
    const to = offset + pair.lastIndex;
    const nameFrom = to - 1 - value.length;
    const name = value.split(",", 1)[0]!;
    out.push({ key, from: nameFrom - key.length - 2, to, name, nameFrom, options: value.slice(name.length) });
  }
  return out;
}

/** Whether `body` and the structs around it are parsed to their end: otherwise some fields would be left behind. */
export function isComplete(body: SyntaxNode): boolean {
  // An empty error node can stay in valid code where the parser paused.
  if (body.getChildren("⚠").some((e) => e.to > e.from)) return false;
  for (let node: SyntaxNode | null = body; node; node = node.parent)
    if (node.name === "StructBody" && node.lastChild?.name !== "}") return false;
  return true;
}

interface TagNames {
  /** The name at the caret. */
  current: string;
  names: TagPair[];
  /** What encoders call the fields that have no name under the key. */
  implicit: Set<string>;
}

export function namesForKey(doc: Text, body: SyntaxNode, key: string) {
  const textOf = (node: SyntaxNode) => doc.sliceString(node.from, node.to);
  const names: TagPair[] = [];
  const implicit = new Set<string>();
  for (const field of body.getChildren("FieldDecl")) {
    const node = field.getChild("String");
    const text = node ? textOf(node) : "";
    // A "json:\"name\"" tag can't be rewritten here, and leaving it out would split the struct's style.
    if (node && !text.startsWith("`")) return null;
    // Go reads the first of two pairs with one key.
    const own = node && tagPairs(text, node.from).find((p) => p.key === key);
    if (own) names.push(own);
    if (own && (own.name || !NAMED_BY_DEFAULT.test(own.options))) continue;
    for (const name of field.getChildren("FieldName").map(textOf)) {
      // Encoders skip unexported fields; those of YAML and BSON lower the names.
      if (/^\p{Lu}/u.test(name)) implicit.add(/^(?:yaml|bson)$/.test(key) ? name.toLowerCase() : name);
    }
  }
  return { names, implicit };
}

/** The names under the tag key at `pos` in its whole struct, or null when the caret isn't on one. */
function tagNamesAt(state: EditorState, pos: number): TagNames | null {
  const textOf = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  for (const side of [1, -1] as const) {
    let tag: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (tag && tag.name !== "String") tag = tag.parent;
    const body = tag?.parent?.name === "FieldDecl" ? tag.parent.parent : null;
    if (!tag || body?.name !== "StructBody") continue;
    const at = tagPairs(textOf(tag), tag.from).find((p) => p.from <= pos && pos <= p.to);
    if (!at || !NAME_KEYS.has(at.key) || !isComplete(body)) continue;
    const found = namesForKey(state.doc, body, at.key);
    if (!found) return null;
    const { names, implicit } = found;
    if (names.some((p) => p.from === at.from)) return { current: at.name, names, implicit };
  }
  return null;
}

/** `name` in `style`, keeping `_` around it (`_id`). Paths, `-` and names like `@type` stay as they are. */
function restyled(name: string, style: IdentifierCase): string {
  const span = /^[\p{L}\p{M}\p{N}_-]+$/u.test(name) ? wordSpan(name) : null;
  if (!span) return name;
  return name.slice(0, span.from) + toIdentifierCase(name.slice(span.from, span.to), style) + name.slice(span.to);
}

/** The edits that write the names at `pos` in `style`; null when nothing changes or two fields would get one name. */
export function tagStyleChanges(state: EditorState, pos: number, style: IdentifierCase): ChangeSpec[] | null {
  const found = tagNamesAt(state, pos);
  if (!found) return null;
  const writtenAs = new Map<string, string>();
  const changes: ChangeSpec[] = [];
  for (const { name, nameFrom } of found.names) {
    if (!name) continue;
    const next = restyled(name, style);
    if ((writtenAs.get(next) ?? name) !== name) return null;
    writtenAs.set(next, name);
    if (next === name) continue;
    if (found.implicit.has(next)) return null;
    changes.push({ from: nameFrom, to: nameFrom + name.length, insert: next });
  }
  return changes.length ? changes : null;
}

export function goTagStyleIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const pos = state.selection.main.head;
  if (state.readOnly || !state.selection.main.empty) return [];
  const found = tagNamesAt(state, pos);
  const styles = found ? STYLES.filter(({ style }) => tagStyleChanges(state, pos, style)) : [];
  if (!found || !styles.length) return [];
  return [
    {
      id: "go.tagNameStyle",
      label: tx("Change field name style in tags"),
      icon: "bulb",
      run: () =>
        openPopup({
          kind: "list",
          anchor: caretAnchor(view, view.state.selection.main.head),
          title: tx("Change field name style in tags"),
          items: styles.map(({ style, label }) => ({
            id: style,
            label,
            detail: restyled(found.current, style),
            run: () => {
              // The document may have changed while the popups were open.
              const changes = view.state.readOnly
                ? null
                : tagStyleChanges(view.state, view.state.selection.main.head, style);
              if (changes) view.dispatch({ changes, userEvent: "input", annotations: isolateHistory.of("full") });
              view.focus();
            },
          })),
        }),
    },
  ];
}
