/** IDEA's "Links should not contain spaces": `[text](some file.md)`, which Markdown shows as text, not as a link. */
import type { Extension, Text } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { MARKDOWN_LINK_SPACES_INSPECTION, MARKDOWN_LINK_SPACES_PRODUCER } from "@/platform/inspections";
import { markdownInspection, type MarkdownProblem } from "./inspection";

/** `](` with a space before its `)` that no title follows. */
const CANDIDATE = /\]\((?:[^\n()]|\([^\n()]*\))* [^\n"')]/;
/** Characters of an address, with balanced parentheses. */
const WORD = String.raw`(?:\\.|[^\\\s()${"`"}]|\((?:\\.|[^\\\n()${"`"}])*\))+`;
/** A title, or the size some renderers take after the address of an image. */
const EXTRA = String.raw`"(?:\\.|[^\\\n"])*"|'(?:\\.|[^\\\n'])*'|=\d*x\d*`;
const DESTINATION = new RegExp(String.raw`\( *(${WORD}(?: +${WORD})*?)(?: +(?:${EXTRA})){0,2} *\)`, "y");
/** An address with an extension or a folder. Others, as in `[3](see below)`, are more often a remark. */
const FILE = /^[^#?]*(?:\.[a-z]\w*|[/\\])(?:[#?].*)?$|^(?:\.{0,2}\/|\.{1,2}\\)\S[^#?]*$/i;
/** A web or mail address, `<some file.md>`, a template tag, another link, or what may be a title: `b.md (T)`. */
const OTHER = /^[a-z][a-z\d+.-]+:|:\/\/|@[a-z]|^<|\{[{%]|\]\(| ["']| \([^()]*\)$/i;

/** `label` as Markdown compares it with those of link definitions. */
const normalized = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

export async function loadLinksWithSpaces(): Promise<(doc: Text) => MarkdownProblem[]> {
  const [{ markdownLanguage }, { decodeLenient, frontMatter }] = await Promise.all([
    import("@codemirror/lang-markdown"),
    import("./render"),
  ]);
  return (doc) => {
    const text = doc.toString();
    const front = frontMatter(text)?.lines ?? 0;
    const start = front < doc.lines ? doc.line(front + 1).from : doc.length;
    const found: (MarkdownProblem & { label: string })[] = [];
    const defined = new Set<string>();
    markdownLanguage.parser.parse(text.slice(start)).iterate({
      enter: ({ name, node, to }) => {
        if (name === "LinkLabel" && node.parent?.name === "LinkReference")
          defined.add(normalized(text.slice(start + node.from + 1, start + to - 1)));
        // With an address or a label the brackets are a link already.
        if ((name !== "Link" && name !== "Image") || node.getChild("URL") || node.getChild("LinkLabel")) return;
        DESTINATION.lastIndex = start + to;
        const match = DESTINATION.exec(text);
        const address = match?.[1];
        if (!address?.includes(" ") || !FILE.test(address) || OTHER.test(address)) return;
        const label = normalized(text.slice(text.indexOf("[", start + node.from) + 1, start + to - 1));
        if (label.startsWith("^")) return;
        const from = match!.index + match![0].indexOf(address);
        // In a name such as `50% off.md`, which can't be decoded, `%` stands for itself.
        const toEscape = decodeLenient(address) === address ? / |%/g : / /g;
        const changes = Array.from(address.matchAll(toEscape), ({ 0: char, index }) => ({
          from: from + index,
          to: from + index + 1,
          insert: encodeURIComponent(char),
        }));
        found.push({ from, to: from + address.length, changes, label });
      },
    });
    // `[label]` with a definition is a link already, and the parentheses are text after it.
    return found.filter(({ label }) => !defined.has(label));
  };
}

export const linkSpacesInspection = (context: EditorDocContext): Extension =>
  markdownInspection(context, {
    inspection: MARKDOWN_LINK_SPACES_INSPECTION,
    producer: MARKDOWN_LINK_SPACES_PRODUCER,
    message: () => tx`A link to a file must not contain spaces`,
    fix: { id: "markdown.escapeLinkSpaces", label: () => tx`Replace spaces with %20` },
    applies: (text) => CANDIDATE.test(text),
    load: loadLinksWithSpaces,
  });
