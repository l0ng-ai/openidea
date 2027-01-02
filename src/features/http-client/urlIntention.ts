/** Generate Request in HTTP Client (⌥↵ on a URL in a string literal or a configuration file). */
import type { EditorState, Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { intentionProviders, type ContributedIntention, type EditorDocContext } from "@/editor/api";
import { lineLiteralAt } from "@/editor/core/cm/literals";
import { tx } from "@/platform/i18n";
import { CJK_PUNCTUATION } from "@/platform/urlText";
import { notifications } from "@/workbench/contributions";
import { appendGeneratedRequests } from "./generatedRequests";

/** A URL needs no quotes here. */
const UNQUOTED = new Set(["yaml", "properties", "dotenv"]);
/** Requests themselves, and XML, where most URLs name a namespace. */
const EXCLUDED = new Set(["http", "xml", "axaml", "uxml"]);

/** `"…/$id"` is a variable; in all but Dart, not between single quotes. */
const DOLLAR_NAME = new Set([
  "dart",
  "dotenv",
  "groovy",
  "kotlin",
  "perl",
  "php",
  "powershell",
  "scala",
  "shellscript",
]);
/** `"…/#{id}"` is a variable; elsewhere `#` starts the fragment. */
const HASH_BRACES = new Set(["ruby", "elixir"]);

/** `\/` and `\u0026` of JSON, `\:` and `\=` of `.properties`: escapes of characters a URL may hold. */
const ESCAPE = "\\\\(?:u00(?:2[356bf]|3[adf]|40|7e)|[/:=#!&])";
/** `{{id}}`, GitHub's `${{github.sha}}`, `{id}`, `${id}` and `#{id}`. */
const VARIABLE = "\\$?\\{\\{[^{}\\s\"']+\\}\\}|[$#]?\\{[\\w.-]+\\}";
/** `ids[]`, `filter[name]`, `[::1]`, `Foo_(bar)`, `Products(${id})`. */
const GROUP = `\\[(?:${VARIABLE}|[\\w.:,%-])*\\]|\\((?:${VARIABLE}|[\\w.:,%=-])*\\)`;
/** One character, unless the next URL of a list starts there: `https://a,https://b`. */
const CHAR = `(?![,;|]https?\\\\?:)[^\\s"'\`<>()[\\]{}\\\\${CJK_PUNCTUATION}]`;
const URL_RE = new RegExp(`\\bhttps?\\\\?:(?:\\\\?/){2}(?:${ESCAPE}|${VARIABLE}|${GROUP}|${CHAR})+`, "gi");
/** The URL goes on with what this can't read: `${a + b}`, `<id>`, PHP's `$user->id`, Swift's `\(id)`, `\u00e9`. */
const UNREAD = /^(?:[([{]|<[^/]|>\w|\\(?![nrt0"'`\\]))/;

/** The URL around `pos` as an HTTP request writes it: escapes decoded, interpolated names as `{{name}}`. */
export function requestUrlAt(state: EditorState, pos: number, language: string): string | null {
  if (EXCLUDED.has(language)) return null;
  const line = state.doc.lineAt(pos);
  for (const m of line.text.matchAll(URL_RE)) {
    const from = line.from + m.index;
    const end = m.index + m[0].length;
    if (pos < from || pos > line.from + end) continue;
    if (UNREAD.test(line.text.slice(end))) return null;
    const literal = lineLiteralAt(state, from);
    if (literal?.kind !== "string" && (literal || !UNQUOTED.has(language))) return null;
    let url = m[0]
      .replace(/[,.;:!?|]+$/, "")
      .replace(/\\u([\da-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
      .replace(/\\/g, "")
      // Attribute values of HTML and JSX.
      .replace(/&amp;/g, "&")
      .replace(/\$?(\{\{[^{}]+\}\})|([$#]?)\{([\w.-]+)\}/g, (_, variable?: string, sign?: string, name?: string) =>
        variable ? variable : `${sign === "#" && !HASH_BRACES.has(language) ? "#" : ""}{{${name}}}`,
      );
    const quote = literal && state.sliceDoc(literal.from, literal.from + 1);
    if (DOLLAR_NAME.has(language) && (quote !== "'" || language === "dart")) {
      // An element or a member, such as PHP's `$user[id]`.
      if (/\$[a-z_]\w*\[/i.test(url)) return null;
      url = url.replace(/\$([a-z_]\w*)/gi, "{{$1}}");
    }
    // A bare `%` is a format's placeholder (`/users/%d`): the value is only known at run time.
    return /^https?:\/\/[^/?#]/i.test(url) && !/%(?![\da-f]{2})/i.test(url) ? url : null;
  }
  return null;
}

async function generate(url: string): Promise<void> {
  try {
    await appendGeneratedRequests([`### GET ${url}\nGET ${url}\n`]);
  } catch (e) {
    notifications().notify({ level: "error", title: tx("Cannot generate the HTTP request"), body: String(e) });
  }
}

export function urlIntentionExtension({ language }: EditorDocContext): Extension {
  if (EXCLUDED.has(language)) return [];
  return intentionProviders.of((view: EditorView): ContributedIntention[] => {
    const url = requestUrlAt(view.state, view.state.selection.main.head, language);
    if (!url) return [];
    return [
      {
        id: "http.generateUrlRequest",
        label: tx("Generate Request in HTTP Client"),
        icon: "file-http",
        run: () => generate(url),
      },
    ];
  });
}
