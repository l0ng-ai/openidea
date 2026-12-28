/** IDEA's "Missing space after header marker": `##Title`, which Markdown shows as text, and the space it needs. */
import type { Extension, Text } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { MARKDOWN_HEADER_SPACE_INSPECTION, MARKDOWN_HEADER_SPACE_PRODUCER } from "@/platform/inspections";
import { markdownInspection, type MarkdownProblem } from "./inspection";

/** `#12` is an issue number, and `#` with U+FE0F or U+20E3 the start of a keycap emoji. */
const MARKER = String.raw`(#{1,6})[^#\s\d\uFE0F\u20E3]`;
/** A line that may start a paragraph with a marker, also in a quote or a list. */
const CANDIDATE = new RegExp(String.raw`^(?:[ \t>*+-]|\d+[.)])*${MARKER}`, "m");
const MISSING_SPACE = new RegExp(String.raw`^${MARKER}\S*`);

export async function loadMissingHeaderSpaces(): Promise<(doc: Text) => MarkdownProblem[]> {
  const [{ markdownLanguage }, { frontMatter }] = await Promise.all([
    import("@codemirror/lang-markdown"),
    import("./render"),
  ]);
  return (doc) => {
    const text = doc.toString();
    const front = frontMatter(text)?.lines ?? 0;
    const start = front < doc.lines ? doc.line(front + 1).from : doc.length;
    const found: MarkdownProblem[] = [];
    markdownLanguage.parser.parse(text.slice(start)).iterate({
      enter: (node) => {
        if (node.name !== "Paragraph") return;
        const from = start + node.from;
        const match = MISSING_SPACE.exec(doc.lineAt(from).text.slice(from - doc.lineAt(from).from));
        if (match)
          found.push({ from, to: from + match[0].length, changes: { from: from + match[1]!.length, insert: " " } });
        return false;
      },
    });
    return found;
  };
}

export const headerSpaceInspection = (context: EditorDocContext): Extension =>
  markdownInspection(context, {
    inspection: MARKDOWN_HEADER_SPACE_INSPECTION,
    producer: MARKDOWN_HEADER_SPACE_PRODUCER,
    message: () => tx`A heading needs a space after the '#' marker`,
    fix: { id: "markdown.insertHeaderSpace", label: () => tx`Insert space after header marker` },
    applies: (text) => CANDIDATE.test(text),
    load: loadMissingHeaderSpaces,
  });
