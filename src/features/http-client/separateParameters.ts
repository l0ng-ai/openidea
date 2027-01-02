/**
 * IDEA's "Put query parameters on separate lines" and "Put form-urlencoded parameters on separate
 * lines" (⌥↵ in `.http` files). The request sent stays the same: `ide-http` joins the lines again.
 */
import { isolateHistory } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import type { ChangeSpec, EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { asyncIntentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import type { HttpRequestBlock } from "@/platform/ipc";
import { parseRequests } from "./store";

const FORM = "application/x-www-form-urlencoded";

/** The matches of `pattern` in `text`, without those inside `{{variables}}`. */
function outsideVariables(text: string, pattern: string): RegExpExecArray[] {
  return [...text.matchAll(new RegExp(`\\{\\{.*?\\}\\}|${pattern}`, "g"))].filter((m) => !m[0].startsWith("{{"));
}

/** Where the request target that starts on 1-based line `n` ends, as `ide-http::parse` reads it. */
function targetEnd(doc: Text, n: number): number {
  let end = 0;
  for (let open = false; n <= doc.lines; n++) {
    const line = doc.line(n);
    const text = line.text.trim();
    if (end && !(/^[ \t]/.test(line.text) && text && (open || /^[?&/]/.test(text)) && !/^[<>]\s+\{%/.test(text))) break;
    const version = /\s+HTTP\/\S*\s*$/.exec(line.text);
    if (version) return line.from + version.index;
    end = line.from + line.text.trimEnd().length;
    open = /[?&]$/.test(text);
  }
  return end;
}

/** The query as `…?`, then `name=value&` on a line of its own for each parameter. */
function queryChanges(state: EditorState, block: HttpRequestBlock, pos: number): ChangeSpec[] {
  const { doc } = state;
  const { from } = doc.line(block.line + 1);
  const target = doc.sliceString(from, targetEnd(doc, block.line + 1));
  // At the end of a line this would read as the protocol version.
  if (/[ \t]HTTP\//.test(target)) return [];
  const wrap = "(?:[ \\t]*\\n[ \\t]*)?";
  const marks = outsideVariables(target, `${wrap}[?&]${wrap}|#`);
  const query = marks.findIndex((m) => m[0].includes("?"));
  const fragment = marks.findIndex((m) => m[0] === "#");
  if (query < 0 || (fragment >= 0 && fragment < query)) return [];
  const start = marks[query]!;
  if (pos < from + start.index + start[0].search(/\S/) || pos > from + target.length) return [];
  const separators = marks
    .slice(query, fragment < 0 ? undefined : fragment)
    // A later `?` is part of a value. At the start of a line, a space would be lost, and `###`, `> {%`
    // and `%}` would not be part of the URL.
    .filter(
      (m, i) => (i === 0 || m[0].includes("&")) && /^(?![<>]\s|%\})[^\s#]/.test(target.slice(m.index + m[0].length)),
    );
  if (!separators.some((m) => m[0] === "&")) return [];
  const indent = state.facet(indentUnit);
  return separators.map((m) => ({
    from: from + m.index,
    to: from + m.index + m[0].length,
    insert: `${m[0].trim()}\n${indent}`,
  }));
}

/** The body as `name = value &` on a line of its own for each parameter. */
function formChanges({ doc }: EditorState, block: HttpRequestBlock, pos: number): ChangeSpec[] {
  const media = block.contentType?.split(";")[0]!.trim().toLowerCase();
  if (media !== FORM || block.bodyStartLine == null || block.bodyEndLine == null) return [];
  const { from } = doc.line(block.bodyStartLine + 1);
  const { to } = doc.line(block.bodyEndLine + 1);
  if (pos < from || pos > to) return [];
  const body = doc.sliceString(from, to);
  const changes: ChangeSpec[] = [];
  let separate = true;
  // The whitespace that `ide-http` drops around `&` and the first `=` of a parameter.
  for (const m of outsideVariables(body, "[ \\t\\n\\f]*[&=][ \\t\\n\\f]*")) {
    const end = m.index + m[0].length;
    const last = end === body.length;
    const ampersand = m[0].includes("&");
    if (!ampersand) {
      const equals = body.indexOf("=", m.index);
      if (body.indexOf("=", body.lastIndexOf("&", equals) + 1) !== equals) continue;
    }
    if (ampersand && !last && !m[0].includes("\n")) separate = false;
    const insert = ampersand ? (last ? " &" : " &\n") : last || body[end] === "&" ? " =" : " = ";
    changes.push({ from: from + m.index, to: from + end, insert });
  }
  if (separate) return [];
  // At the start of a line these would read as a separator, a file, a response handler or the end of a script.
  return /(?:^|[&\n])\s*(?:###|[<>]|%\})/.test(body) ? [] : changes;
}

export async function separateParametersIntentions(
  view: EditorView,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length > 1) return [];
  // Not the blocks of the gutter icons, which lag behind while typing. A file that does not parse has none.
  const blocks = await parseRequests(state.doc.toString()).catch(() => []);
  if (signal.aborted || view.state.doc !== state.doc) return [];
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos).number - 1;
  const block = blocks.find((b) => b.kind === "request" && b.line <= line && line <= b.endLine);
  if (!block) return [];
  const intention = (id: string, label: string, changes: ChangeSpec[]): ContributedIntention[] =>
    changes.length
      ? [
          {
            id,
            label,
            run: () => {
              if (view.state.doc !== state.doc || view.state.readOnly) return;
              view.dispatch({
                changes,
                scrollIntoView: true,
                userEvent: "input.separateParameters",
                annotations: isolateHistory.of("full"),
              });
            },
          },
        ]
      : [];
  return [
    ...intention("http.separateQuery", tx("Put query parameters on separate lines"), queryChanges(state, block, pos)),
    ...intention(
      "http.separateForm",
      tx("Put form-urlencoded parameters on separate lines"),
      formChanges(state, block, pos),
    ),
  ];
}

export const separateParameters: Extension = asyncIntentionProviders.of(separateParametersIntentions);
